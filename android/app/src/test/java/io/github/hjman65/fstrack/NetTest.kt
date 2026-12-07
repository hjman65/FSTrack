package io.github.hjman65.fstrack

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class NetTest {
    @Test
    fun parsesAddresses() {
        assertEquals("192.168.1.20" to Net.DEFAULT_PORT, Net.parseAddress("192.168.1.20"))
        assertEquals("192.168.1.20" to 9000, Net.parseAddress(" http://192.168.1.20:9000/ "))
        assertEquals("fe80::1" to 8788, Net.parseAddress("[fe80::1]:8788"))
        assertEquals("fe80::1" to Net.DEFAULT_PORT, Net.parseAddress("[fe80::1]"))
        assertNull(Net.parseAddress(""))
        assertNull(Net.parseAddress("pc:notaport"))
        assertNull(Net.parseAddress("pc:70000"))
        assertNull(Net.parseAddress("a:b:c"))
    }

    @Test
    fun buildsUrls() {
        assertEquals("http://192.168.1.20:8788/", baseUrl("192.168.1.20", 8788))
        assertEquals("http://[fe80::1]:8788/", baseUrl("fe80::1", 8788))
    }
}
