package be.gtfsbe.chb.dto;

/**
 * Een live quay waarvan de locatie verdacht lijkt. {@code reason}: camera (Street View-camera ver van de quay),
 * heading (de curator kijkt van de quay weg) of sources (de bronlocaties liggen ver uiteen).
 * {@code meters}: de afstand achter die reden. {@code total}: aantal rijen dat aan de filter voldoet.
 */
public record LocationSuspect(long id, String path, String reason, int meters, long total) {
}
