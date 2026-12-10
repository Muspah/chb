package be.gtfsbe.chb.dto;

import java.time.LocalDate;

/**
 * Rij van chb.quay_lines (ndov V232, chb#39): een lijn + bestemming die de quay bedient.
 * {@code destinationFrom}: headsign | last_stop (naam van de laatste halte, de terugval).
 * {@code trips}: ritten in de hele dataset; {@code firstDate}/{@code lastDate}: eerste en laatste rijdag, null = geen.
 */
public record QuayLine(long lineId, String sourceSchema, String publicCode, String lineName, String transportMode,
                       String destination, String destinationFrom, boolean terminatesHere, long trips,
                       LocalDate firstDate, LocalDate lastDate) {
}
