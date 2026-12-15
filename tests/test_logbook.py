from fstrack.logbook import Logbook


def test_remove_flights_that_are_not_complete():
    book = Logbook(":memory:")
    keep = book.create_flight(sim="demo", status="complete", dep_ident="KSEA", arr_ident="KPDX")
    going = book.create_flight(sim="demo", status="active")
    book.create_flight(sim="demo", status="incomplete", dep_ident="KSEA")
    book.create_flight(sim="demo", status="complete", dep_ident=None, arr_ident="KPDX")
    book.create_flight(sim="demo", status="complete", dep_ident="KSEA", arr_ident=None)
    assert book.count_not_complete() == 3
    assert book.delete_not_complete() == 3
    assert sorted(f["id"] for f in book.list_flights()) == sorted([keep, going])
    assert book.count_not_complete() == 0
