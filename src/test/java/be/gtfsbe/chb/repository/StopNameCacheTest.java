package be.gtfsbe.chb.repository;

import org.junit.jupiter.api.Test;

import java.util.List;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.assertEquals;

class StopNameCacheTest {

    private static StopNameCache.Names names(String name) {
        return new StopNameCache.Names(Map.of("nl", name), name, "nl", null, "nl", List.of());
    }

    @Test
    void mergedReplacesTouchedIdsAndDropsTheOnesTheViewNoLongerGives() {
        Map<Long, StopNameCache.Names> before = Map.of(1L, names("a"), 2L, names("b"), 3L, names("c"));
        Map<Long, StopNameCache.Names> after = StopNameCache.merged(before, List.of(2L, 3L, 4L),
            Map.of(2L, names("B"), 4L, names("d")));
        assertEquals(Map.of(1L, names("a"), 2L, names("B"), 4L, names("d")), after);
    }
}
