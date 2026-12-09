package be.gtfsbe.chb.service;

import org.junit.jupiter.api.Test;
import org.postgresql.util.PSQLException;
import org.postgresql.util.ServerErrorMessage;
import org.springframework.dao.DataIntegrityViolationException;
import org.springframework.http.HttpStatus;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNull;

class EditorTransactionRunnerTest {

    private static RuntimeException pg(String sqlState) {
        return new DataIntegrityViolationException("x", new PSQLException(new ServerErrorMessage("SERROR\0C" + sqlState + "\0Mrefused\0")));
    }

    @Test
    void unknownUcCodeIsShownAsRefusal() {
        // Guards added later in ndov (UC009, ndov#192 mixed-mode) must reach the curator, not a 500.
        var e = EditorTransactionRunner.translate(pg("UC010"));
        assertEquals(HttpStatus.BAD_REQUEST, e.status());
        assertEquals("UC010", e.sqlState());
        assertEquals("refused", e.getMessage());
    }

    @Test
    void knownCodesKeepTheirStatus() {
        assertEquals(HttpStatus.CONFLICT, EditorTransactionRunner.translate(pg("UC001")).status());
        assertEquals(HttpStatus.NOT_FOUND, EditorTransactionRunner.translate(pg("UC002")).status());
    }

    @Test
    void otherSqlStatesStayUnhandled() {
        assertNull(EditorTransactionRunner.translate(pg("08006")));
    }
}
