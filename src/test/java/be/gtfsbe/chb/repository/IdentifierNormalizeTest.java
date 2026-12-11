package be.gtfsbe.chb.repository;

import static org.junit.jupiter.api.Assertions.assertEquals;

import org.junit.jupiter.api.Test;

class IdentifierNormalizeTest {

    @Test
    void nlChbQuayAcceptsQuayCodeAndFullIdForms() {
        assertEquals("72790005", StopEditorRepository.normalizeIdentifier("nl_chb_quay", "NL:Q:72790005"));
        assertEquals("72790005", StopEditorRepository.normalizeIdentifier("nl_chb_quay", " NL:CHB:Quay:72790005 "));
        assertEquals("79450050", StopEditorRepository.normalizeIdentifier("nl_chb_quay", "BE:Q:79450050"));
        assertEquals("72790005", StopEditorRepository.normalizeIdentifier("nl_chb_quay", "72790005"));
        // other forms are left for the database to reject with its message
        assertEquals("NL:S:almb", StopEditorRepository.normalizeIdentifier("nl_chb_quay", "NL:S:almb"));
        // other schemes untouched (apart from surrounding whitespace)
        assertEquals("NL:Q:1", StopEditorRepository.normalizeIdentifier("dhid_quay", "NL:Q:1"));
    }
}
