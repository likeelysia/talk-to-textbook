package io.github.likeelysia.formalagent.usage;

import static org.junit.jupiter.api.Assertions.*;
import com.fasterxml.jackson.databind.ObjectMapper;
import io.github.likeelysia.formalagent.exception.AgentException;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.concurrent.*;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

class ReviewQuotaTest {
    @TempDir Path tmp;

    @Test void oneDailySlotAcrossConcurrentRequests() throws Exception {
        var store = new UsageStore(new ObjectMapper(), tmp.resolve("usage.json").toString(), 1, 10, 100);
        var service = new UsageService(store, 100, 0, 0);
        var gate = new CyclicBarrier(12);
        var pool = Executors.newFixedThreadPool(12);
        var jobs = new ArrayList<Future<UsageService.Reservation>>();
        try {
            for (int i = 0; i < 12; i++) jobs.add(pool.submit(() -> {
                gate.await(10, TimeUnit.SECONDS);
                try { return service.reserve("reader", false, 1); }
                catch (AgentException e) { assertTrue(e.getMessage().contains("今日")); return null; }
            }));
            var won = new ArrayList<UsageService.Reservation>();
            for (var job : jobs) {
                var result = job.get(15, TimeUnit.SECONDS);
                if (result != null) won.add(result);
            }
            assertEquals(1, won.size());
            assertEquals(1, store.todayUsage("reader").requests());
            won.get(0).finish("q", "a");
            won.get(0).finish("q", "a");
            won.get(0).cancelBeforeStart();
            assertEquals(1, store.todayUsage("reader").inputTokens());
            assertEquals(1, store.todayUsage("reader").requests());
        } finally {
            pool.shutdownNow();
        }
    }

    @Test void reservationsCoverGlobalAndMonthlyLimitsEvenAcrossRestart() {
        var file = tmp.resolve("usage.json").toString();
        var store = new UsageStore(new ObjectMapper(), file, 0, 3, 4);
        var service = new UsageService(store, 4, 0, 0);
        var first = service.reserve("a", false, 3);
        assertThrows(AgentException.class, () -> service.reserve("a", false, 1));
        assertThrows(AgentException.class, () -> service.reserve("b", false, 2));
        var restarted = new UsageStore(new ObjectMapper(), file, 0, 3, 4);
        assertEquals(3, restarted.globalMonthRequests());
        first.cancelBeforeStart();
        first.cancelBeforeStart();
        first.finish("q", "a");
        assertEquals(0, store.globalMonthRequests());
        service.reserve("b", false, 2).finish("q", "a");
        assertEquals(2, store.globalMonthRequests());
    }

    @Test void twoAccountsCompeteForLastGlobalSlot() throws Exception {
        var store = new UsageStore(new ObjectMapper(), tmp.resolve("global.json").toString(), 0, 0, 1);
        var service = new UsageService(store, 1, 0, 0);
        var gate = new CyclicBarrier(2);
        var pool = Executors.newFixedThreadPool(2);
        try {
            var jobs = new ArrayList<Future<Integer>>();
            for (String user : new String[]{"first", "second"}) jobs.add(pool.submit(() -> {
                gate.await(5, TimeUnit.SECONDS);
                try {
                    service.reserve(user, false, 1).finish("q", "a");
                    return 1;
                } catch (AgentException e) {
                    assertTrue(e.getMessage().contains("全站"));
                    return 0;
                }
            }));
            assertEquals(1, jobs.get(0).get() + jobs.get(1).get());
            assertEquals(1, store.globalMonthRequests());
        } finally {
            pool.shutdownNow();
        }
    }

    @Test void unusedPartsOfImagesAreReturnedOnce() {
        var store = new UsageStore(new ObjectMapper(), tmp.resolve("images.json").toString(), 3, 4, 5);
        var service = new UsageService(store, 5, 0, 0);
        var batch = service.reserve("reader", false, 3);
        assertThrows(AgentException.class, () -> service.reserve("reader", false, 1));
        batch.finish(2, "q", null);
        batch.finish(2, "q", null);
        assertEquals(2, store.todayUsage("reader").requests());
        service.reserve("reader", false, 1).finish("q", "answer");
        assertEquals(3, store.todayUsage("reader").requests());
    }
}
