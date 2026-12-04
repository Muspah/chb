package be.gtfsbe.chb.dto;

/**
 * Een live quay zonder bevestigde Street View (attribuut streetview, ndov V216/V217).
 * {@code total}: aantal quays dat aan de filter voldoet, op elke rij hetzelfde (count(*) OVER ()).
 */
public record StreetViewWorklistItem(long id, String path, String transportMode, String publicCode, long total) {
}
