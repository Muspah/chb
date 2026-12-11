package be.gtfsbe.chb.repository;

import org.junit.jupiter.api.Test;

import java.util.List;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

class IdSearchTest {

    @Test
    void privateCodesExpandToPublishedIds() {
        assertEquals(List.of("be:q:00008374", "BE:SPR:Quay:00008374"), StopViewerRepository.netexIdCandidates("be:q:00008374"));
        assertEquals(List.of("BE:S:00000001", "BE:SPR:StopPlace:00000001", "BE:GTFS:ScheduledStopPoint:00000001"),
            StopViewerRepository.netexIdCandidates("BE:S:00000001"));
    }

    @Test
    void registerIdGetsUpperCaseCodespace() {
        assertEquals(List.of("be:spr:Quay:00008374", "BE:SPR:Quay:00008374"), StopViewerRepository.netexIdCandidates("be:spr:Quay:00008374"));
        assertEquals(List.of("delijn:301234"), StopViewerRepository.netexIdCandidates("delijn:301234"));
    }

    @Test
    void onlyIdShapedQueriesHitTheIdSearch() {
        assertTrue(StopViewerRepository.looksLikeId("BE:SPR:Quay:00008374"));
        assertTrue(StopViewerRepository.looksLikeId("8814001"));
        assertFalse(StopViewerRepository.looksLikeId("Gent Sint-Pieters"));
        assertFalse(StopViewerRepository.looksLikeId("Lijn 4"));
        assertFalse(StopViewerRepository.looksLikeId("Gent"));
    }
}
