package be.gtfsbe.chb.dto;

/**
 * {@code sourceCodes} is een kommagescheiden lijst van {@code bronschema:broncode}
 * (bv. {@code sncbnmbs:8893013_2}), leeg voor een synthetische groeperingsknoop zonder brondata.
 * {@code matchedId}: bij een treffer op id het id dat matchte (BE:SPR:Quay:..., delijn:301234, uic:...), anders null.
 * {@code id} is dan ook een quay als het id bij een quay hoort.
 */
public record StopSearchResult(long id, String path, String sourceCodes, String matchedId) {
}
