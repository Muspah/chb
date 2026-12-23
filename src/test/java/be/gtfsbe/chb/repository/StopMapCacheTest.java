package be.gtfsbe.chb.repository;

import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.RowCallbackHandler;
import tools.jackson.databind.json.JsonMapper;

import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CountDownLatch;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertSame;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.timeout;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

class StopMapCacheTest {

    private final StopViewerRepository repository = mock(StopViewerRepository.class);
    private final StopNameCache names = mock(StopNameCache.class);
    private final StopMapCache cache = new StopMapCache(repository, names, JsonMapper.builder().build());

    @Test
    void rebuildsAfterAnEditAndRefreshesNewNamesInTheBackground() {
        List<Object[]> rows = List.<Object[]>of(new Object[] {1L, 4.35, 50.85, "Centraal", null, null, "bus", null, "w", 2});
        when(repository.findMapRows(anyString())).thenReturn(rows);

        StopMapCache.Snapshot first = cache.get("nl");
        assertEquals("{\"stops\":[[1,4.35,50.85,\"Centraal\",null,null,\"bus\",null,\"w\",2]]}",
            new String(first.json(), StandardCharsets.UTF_8));
        assertSame(first, cache.get("nl"));
        verify(repository, times(1)).findMapRows("nl");

        cache.invalidate();
        StopMapCache.Snapshot afterEdit = cache.get("nl");
        verify(repository, times(2)).findMapRows("nl");
        assertEquals(first.etag(), afterEdit.etag()); // zelfde inhoud: de browser krijgt een 304

        // Nieuwe namen (5-minutenverversing): meteen de vorige set, de nieuwe komt op de achtergrond.
        when(names.version()).thenReturn(1L);
        assertSame(afterEdit, cache.get("nl"));
        verify(repository, timeout(2000).times(3)).findMapRows("nl");

        // Een onbekende taal deelt de defaultvariant; een andere inhoud geeft een andere ETag.
        when(repository.findMapRows("")).thenReturn(List.<Object[]>of(new Object[] {2L}));
        assertSame(cache.get("ja"), cache.get("xx"));
        assertNotEquals(first.etag(), cache.get("ja").etag());
    }

    // Na een herstart bewaarde de kaart de kale namen, omdat ze vóór de namencache klaar was.
    @Test
    void waitsForTheFirstNameLoad() throws Exception {
        CountDownLatch database = new CountDownLatch(1);
        JdbcTemplate jdbc = mock(JdbcTemplate.class);
        doAnswer(i -> {
            database.await();
            return null;
        }).when(jdbc).query(anyString(), any(RowCallbackHandler.class), any(Object[].class));
        StopMapCache starting = new StopMapCache(repository, new StopNameCache(jdbc), JsonMapper.builder().build());

        CompletableFuture<StopMapCache.Snapshot> map = CompletableFuture.supplyAsync(() -> starting.get("nl"));
        verify(jdbc, timeout(2000)).query(anyString(), any(RowCallbackHandler.class), any(Object[].class));
        Thread.sleep(200);
        verify(repository, never()).findMapRows("nl");

        database.countDown();
        map.get(5, java.util.concurrent.TimeUnit.SECONDS);
        verify(repository).findMapRows("nl");
    }
}
