import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("com.chaquo.python")
}

// The release workflow passes the FSTrack version (-PfstrackVersion=0.9.0), so the app and the
// PC program share version numbers. 0.9.0 -> versionCode 900.
val fstrackVersion = (findProperty("fstrackVersion") as String?) ?: "0.0.1"
val versionParts = fstrackVersion.split(".").map { it.toIntOrNull() ?: 0 } + listOf(0, 0, 0)

// Release signing comes from the environment (GitHub secrets); without it the release build is unsigned.
val keystore: String? = System.getenv("FSTRACK_KEYSTORE")

android {
    namespace = "io.github.hjman65.fstrack"
    compileSdk = 35

    defaultConfig {
        applicationId = "io.github.hjman65.fstrack"
        minSdk = 26
        targetSdk = 35
        versionCode = maxOf(1, versionParts[0] * 10000 + versionParts[1] * 100 + versionParts[2])
        versionName = fstrackVersion
        ndk {
            // Python 3.12 is 64-bit only; arm64 covers practically every phone since 2017.
            abiFilters += listOf("arm64-v8a")
        }
    }

    // Without a PC, the app shows FSTrack's own web page: bundle it straight from fstrack/static.
    sourceSets {
        getByName("main") {
            assets.srcDir("../../fstrack/static")
        }
    }

    signingConfigs {
        if (keystore != null) {
            create("release") {
                storeFile = file(keystore)
                storePassword = System.getenv("FSTRACK_KEYSTORE_PASSWORD")
                keyAlias = System.getenv("FSTRACK_KEY_ALIAS")
                keyPassword = System.getenv("FSTRACK_KEY_PASSWORD")
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
            if (keystore != null) signingConfig = signingConfigs.getByName("release")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

kotlin {
    compilerOptions { jvmTarget.set(JvmTarget.JVM_17) }
}

// ...and run FSTrack's own Python modules on the phone (weather, VATSIM, airports, diagrams,
// SimBrief), through Chaquopy. They only use the standard library. Copied, not linked, because
// Python needs them inside an "fstrack" package directory.
val fstrackPython = layout.buildDirectory.dir("fstrack-python")
val copyFstrackPython by tasks.registering(Sync::class) {
    from("../../fstrack") {
        include("*.py")
        into("fstrack")
    }
    into(fstrackPython)
}
tasks.configureEach {
    if (name != copyFstrackPython.name && (name == "preBuild" || name.contains("Python"))) dependsOn(copyFstrackPython)
}

chaquopy {
    defaultConfig {
        version = "3.12"
    }
    sourceSets {
        getByName("main") {
            srcDir(fstrackPython.get().asFile)
        }
    }
}

dependencies {
    testImplementation("junit:junit:4.13.2")
    testImplementation("org.json:json:20240303")  // the real org.json, for parsing tests off-device
}
