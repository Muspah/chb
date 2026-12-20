package be.gtfsbe.chb.dto;

import java.time.LocalDate;

/**
 * Rij van chb.quay_lines (ndov V232, chb#39): een lijn + bestemming die de quay bedient.
 * {@code destinationFrom}: headsign (tekst van de bron) | headsign_stop_names (STIB-sleutel vervangen door de namen
 * van die halte, V262) | last_stop (naam van de laatste halte, de terugval). {@code lineNameFrom}: line | stop_names.
 * {@code lineNames}/{@code destinationNames}/{@code viaNames}: "fr: ... · nl: ...", null = geen talen.
 * {@code via}: de via van de headsign (chb.destination_mapping, ndov V263), null = geen.
 * {@code trips}: ritten in de hele dataset; {@code firstDate}/{@code lastDate}: eerste en laatste rijdag, null = geen.
 */
public record QuayLine(long lineId, String sourceSchema, String publicCode, String lineName, String lineNames,
                       String lineNameFrom, String transportMode, String destination, String destinationNames,
                       String destinationFrom, String via, String viaNames, boolean terminatesHere, long trips,
                       LocalDate firstDate, LocalDate lastDate) {
}
