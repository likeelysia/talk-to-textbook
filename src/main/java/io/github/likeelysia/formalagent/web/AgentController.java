package io.github.likeelysia.formalagent.web;

import io.github.likeelysia.formalagent.agent.AgentResult;
import io.github.likeelysia.formalagent.agent.PythonWorker;
import com.fasterxml.jackson.databind.JsonNode;
import java.util.Map;
import io.github.likeelysia.formalagent.conversation.ConversationService;
import io.github.likeelysia.formalagent.exception.AgentException;
import io.github.likeelysia.formalagent.llm.VisionClient;
import io.github.likeelysia.formalagent.prompt.Prompts;
import io.github.likeelysia.formalagent.service.AssistantService;
import io.github.likeelysia.formalagent.service.FileStorage;
import io.github.likeelysia.formalagent.service.UserScopeFactory;
import io.github.likeelysia.formalagent.usage.UsageService;
import java.io.IOException;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.atomic.AtomicInteger;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.core.io.FileSystemResource;
import org.springframework.core.io.Resource;
import org.springframework.http.MediaType;
import org.springframework.http.MediaTypeFactory;
import org.springframework.http.ResponseEntity;
import org.springframework.security.core.Authentication;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.multipart.MultipartFile;
import org.springframework.web.util.UriUtils;

/**
 * Agent 问答接口:POST /api/agent
 *
 * <p>支持两种调用:
 * <ul>
 *   <li>{@code application/json} —— {@code {"question":"..."}} 纯文本提问;</li>
 *   <li>{@code multipart/form-data} —— 上传<b>图片</b>(最多 {@value #MAX_IMAGES} 张,可选再带 {@code question});
 *       逐张让视觉模型"看懂",按序号合并成一段文字,再交给 Agent 去查知识库回答。</li>
 * </ul>
 *
 * <p>和以前的"固定流水线"不同:这里把"工具"交给模型,由它自己决定查不查、查几次。
 * 返回里带上 {@code trace}(它调了哪些工具),方便观察它到底"想了什么"。
 *
 * <p><b>为什么逐张识别、而不是一次把多张图塞给模型:</b>
 * <ol>
 *   <li>视觉侧组织并发上限=1,逐张本来就是串行排队;</li>
 *   <li>单张失败可以跳过,不至于整批报废;</li>
 *   <li>N 张图的 base64 塞进同一个请求体会让体积膨胀到十几 MB,超时风险大。</li>
 * </ol>
 */
@RestController
@RequestMapping("/api")
public class AgentController {

    private static final Logger log = LoggerFactory.getLogger(AgentController.class);

    /** 一次最多允许多少张图片。前端也按这个数做限制,这里是服务端兜底。 */
    public static final int MAX_IMAGES = 10;

    private final AssistantService assistant;
    private final VisionClient vision;
    private final FileStorage fileStorage;
    private final ConversationService conversations;
    private final UserScopeFactory users;
    private final CurrentUser currentUser;

    /** 用量服务在单测里可能没有；没有就跳过配额，不影响旧调用。 */
    @Autowired(required = false)
    private UsageService usage;

    public AgentController(AssistantService assistant, VisionClient vision, FileStorage fileStorage,
                           ConversationService conversations) {
        this(assistant, vision, fileStorage, conversations, null, null);
    }

    @org.springframework.beans.factory.annotation.Autowired
    public AgentController(AssistantService assistant, VisionClient vision, FileStorage fileStorage,
                           ConversationService conversations, UserScopeFactory users,
                           CurrentUser currentUser) {
        this.assistant = assistant;
        this.vision = vision;
        this.fileStorage = fileStorage;
        this.conversations = conversations;
        this.users = users;
        this.currentUser = currentUser;
    }

    private AssistantService assistant(Authentication auth) {
        return users == null ? assistant : users.of(currentUser.id(auth)).assistant();
    }

    private ConversationService conversations(Authentication auth) {
        return users == null ? conversations : users.of(currentUser.id(auth)).conversations();
    }

    /**
     * 请求体:{"question":"...","conversationId":"default"}。
     *
     * <p>{@code conversationId} 可以不传 —— 不传就落到「默认对话」,老前端不用改。
     */
    public record AgentRequest(String question, String conversationId, boolean webSearch) {
        public AgentRequest(String question, String conversationId) {
            this(question, conversationId, false);
        }
    }

    /** 响应体:{"answer":"...【出处】...","steps":2,"trace":[...],"conversationId":"default"}。 */
    public record AgentResponse(String answer, int steps, List<String> trace, String conversationId) {
    }

    /** 纯文本提问。 */
    @PostMapping(value = "/agent", consumes = MediaType.APPLICATION_JSON_VALUE)
    public AgentResponse agent(Authentication auth, @RequestBody AgentRequest req) {
        if (req == null || req.question() == null || req.question().isBlank()) {
            throw new AgentException("question 不能为空");
        }
        String owner = owner(auth);
        if (usage != null) conversations(auth).requireExisting(req.conversationId());
        var reservation = reserve(auth, owner, 1);
        AgentResponse response = null;
        try {
            AssistantService scoped = assistant(auth);
            response = !req.webSearch()
                    ? ask(scoped, req.conversationId(), req.question())
                    : response(scoped.ask(req.conversationId(), req.question(), true));
            return response;
        } finally {
            recordUsage(reservation, 1, req.question(), response == null ? null : response.answer());
        }
    }

    public AgentResponse agent(AgentRequest req) {
        if (req == null || req.question() == null || req.question().isBlank()) {
            throw new AgentException("question 不能为空");
        }
        if (!req.webSearch()) return ask(assistant, req.conversationId(), req.question());
        return response(assistant.ask(req.conversationId(), req.question(), true));
    }

    /** 已发送图片：只允许本人访问；文件名不可猜测，仍做归属校验。 */
    @GetMapping("/images/{owner}/{name:.+}")
    public ResponseEntity<Resource> image(Authentication auth,
                                          @PathVariable String owner,
                                          @PathVariable String name) {
        if (currentUser == null || !currentUser.id(auth).equals(owner))
            throw new AgentException("图片不存在");
        Path path = fileStorage.resolve(owner, name);
        MediaType type = MediaTypeFactory.getMediaType(path.getFileName().toString())
                .orElse(MediaType.APPLICATION_OCTET_STREAM);
        return ResponseEntity.ok().contentType(type).body(new FileSystemResource(path));
    }

    public record Reading(String name, String text) {}
    public record ImageQuestion(List<Reading> images, String question, String conversationId) {}

    /** 首次上传和独立复读共用同一张图，每次视觉调用独立计量。 */
    @PostMapping(value = "/agent/read-image", consumes = MediaType.MULTIPART_FORM_DATA_VALUE)
    public Reading readImage(Authentication auth,
                             @RequestParam(value = "file", required = false) MultipartFile file,
                             @RequestParam(value = "name", required = false) String name,
                             @RequestParam("conversationId") String conversationId) throws IOException {
        String user = owner(auth);
        conversations(auth).requireExisting(conversationId);
        if (file != null && file.isEmpty()) throw new AgentException("图片为空");
        var reservation = reserve(auth, user, 1);
        Path path;
        try {
            if (file == null) {
                path = fileStorage.resolve(user, name);
            } else {
                try (var stream = file.getInputStream()) {
                    path = fileStorage.store(user, file.getOriginalFilename(), stream);
                }
            }
        } catch (IOException | RuntimeException failure) {
            if (reservation != null) reservation.cancelBeforeStart();
            throw failure;
        }
        String text = null;
        boolean[] started = {false};
        try {
            var reading = PythonWorker.run("read", imageData("", 1, file == null), event -> {
                visionIndex(event, 0, 1);
                started[0] = true;
                String value = vision.ask(path, event.get("prompt").asText());
                if (value == null || value.isBlank()) throw new AgentException("未识别到内容，请重新拍摄");
                return Map.of("ok", true, "text", value.strip());
            });
            text = reading.get(0).get("text").asText();
            return new Reading(path.getFileName().toString(), text.strip());
        } finally {
            recordUsage(reservation, started[0] ? 1 : 0, "图片转写", text);
        }
    }

    @PostMapping("/agent/solve-images")
    public AgentResponse solveImages(Authentication auth, @RequestBody ImageQuestion req) {
        String user = owner(auth);
        String id = conversations(auth).requireExisting(req.conversationId());
        if (req.images() == null || req.images().isEmpty() || req.images().size() > MAX_IMAGES)
            throw new AgentException("图片数量不正确");
        List<String> urls = new ArrayList<>();
        int chars = 0;
        List<Object> readings = new ArrayList<>();
        var charset = java.nio.charset.StandardCharsets.UTF_8;
        for (Reading item : req.images()) {
            if (item == null || item.text() == null || item.text().isBlank() || item.text().length() > 16000)
                throw new AgentException("每张图片转写需为 1 至 16000 字");
            Path file = fileStorage.resolve(user, item.name());
            urls.add("/api/images/" + UriUtils.encodePathSegment(user, charset) + "/"
                    + UriUtils.encodePathSegment(file.getFileName().toString(), charset));
            chars += item.text().length() + 10;
            readings.add(Map.of("ok", true, "text", item.text().strip()));
        }
        String q = req.question() == null ? "" : req.question().strip();
        if (q.length() > 16000 || chars > 60000) throw new AgentException("内容过长，请分批提问");
        String prompt = PythonWorker.run("images", Map.of("question", q, "readings", readings),
                event -> { throw PythonWorker.invalid(); }).get("prompt").asText();
        var reservation = reserve(auth, user, 1);
        AgentResponse result = null;
        try {
            result = ask(assistant(auth), id, prompt, q.isEmpty() ? "(" + urls.size() + " 张图片)" : q, urls);
            return result;
        } finally {
            recordUsage(reservation, 1, prompt, result == null ? null : result.answer());
        }
    }

    /**
     * 图片提问:上传 1~{@value #MAX_IMAGES} 张图片 →(逐张视觉识别)→ 合并成一段文字 → 交给 Agent 回答。
     *
     * @param files          图片,字段名统一为 {@code files}(可重复);上限 {@value #MAX_IMAGES} 张
     * @param question       可选,用户的文字问题;不传则只依据图片内容回答
     * @param conversationId 可选,记到哪个会话;不传 = 默认对话
     */
    @PostMapping(value = "/agent", consumes = MediaType.MULTIPART_FORM_DATA_VALUE)
    public AgentResponse agentWithImage(Authentication auth,
                                        @RequestParam("files") List<MultipartFile> files,
                                        @RequestParam(value = "question", required = false) String question,
                                        @RequestParam(value = "conversationId", required = false) String conversationId) {
        String owner = owner(auth);
        if (files == null || files.stream().allMatch(MultipartFile::isEmpty)) {
            throw new AgentException("files 不能为空");
        }
        if (files.size() > MAX_IMAGES) {
            throw new AgentException("一次最多 " + MAX_IMAGES + " 张图片,当前收到 " + files.size() + " 张");
        }
        // 会话 id 先验掉:识别 10 张图要花两分钟,别等跑完才发现要记到一个不存在的会话里
        String id = conversations(auth).requireExisting(conversationId);

        var reservation = reserve(auth, owner, 1 + files.size());
        var used = new AtomicInteger();
        AgentResponse response = null;
        try {
            response = image(assistant(auth), files, question, id, owner, used);
            return response;
        } finally {
            recordUsage(reservation, used.get(), question, response == null ? null : response.answer());
        }
    }

    public AgentResponse agentWithImage(List<MultipartFile> files, String question,
                                        String conversationId) {
        return agentWithImage(null, files, question, conversationId);
    }

    private AgentResponse image(AssistantService assistant, List<MultipartFile> files,
                                String question, String id,
                                String owner, AtomicInteger used) {
        List<String> imageUrls = new ArrayList<>();
        int[] expected = {0};
        JsonNode reply = PythonWorker.run("images", imageData(question, files.size(), false), event -> {
            int index = visionIndex(event, expected[0]++, files.size());
            MultipartFile file = files.get(index);
            if (file.isEmpty()) return skipped("空文件");
            try (var stream = file.getInputStream()) {
                Path stored = fileStorage.store(owner, file.getOriginalFilename(), stream);
                if (owner != null) {
                    var charset = java.nio.charset.StandardCharsets.UTF_8;
                    imageUrls.add("/api/images/" + UriUtils.encodePathSegment(owner, charset) + "/"
                            + UriUtils.encodePathSegment(stored.getFileName().toString(), charset));
                }
                used.incrementAndGet();
                String text = vision.ask(stored, event.get("prompt").asText());
                if (text == null || text.isBlank()) return skipped("识别失败");
                return Map.of("ok", true, "text", text);
            } catch (IOException e) {
                return skipped("读取失败");
            } catch (RuntimeException e) {
                return skipped("识别失败");
            }
        });
        if (reply.has("error")) throw new AgentException(reply.get("error").asText());
        String finalQuestion = reply.get("prompt").asText();
        boolean hasQuestion = question != null && !question.isBlank();
        // 存进历史的用「用户原本那句话 / 几张图」,而不是拼给模型的那一大段 OCR 文本
        String display = hasQuestion ? question : "(" + files.size() + " 张图片)";
        used.incrementAndGet();
        return ask(assistant, id, finalQuestion.trim(), display, imageUrls);
    }

    private static Map<String, Object> imageData(String question, int count, boolean repeat) {
        return Map.of("question", question == null ? "" : question, "count", count,
                "repeat", repeat, "prompt", Prompts.get("image-question"));
    }

    private static int visionIndex(JsonNode event, int expected, int count) {
        if (!"vision".equals(event.path("op").asText()) || !event.path("prompt").isTextual()
                || event.path("index").asInt(-1) != expected || expected >= count) {
            throw PythonWorker.invalid();
        }
        return expected;
    }

    private static Map<String, Object> skipped(String reason) {
        return Map.of("ok", false, "text", "(" + reason + ",已跳过)");
    }

    /** 文本提问入口:模型看到的问题 = 存进历史的问题。 */
    private AgentResponse ask(AssistantService assistant, String conversationId, String question) {
        return ask(assistant, conversationId, question, question, null);
    }

    private AgentResponse ask(AssistantService assistant, String conversationId,
                              String modelQuestion, String displayQuestion, List<String> images) {
        AssistantService.Turn turn = images == null || images.isEmpty()
                ? assistant.ask(conversationId, modelQuestion, displayQuestion)
                : assistant.ask(conversationId, modelQuestion, displayQuestion, images);
        return response(turn);
    }

    private String owner(Authentication auth) {
        return currentUser == null ? null : currentUser.id(auth);
    }

    private UsageService.Reservation reserve(Authentication auth, String owner, int units) {
        return usage == null || owner == null ? null : usage.reserve(owner, currentUser.admin(auth), units);
    }

    private void recordUsage(UsageService.Reservation reservation, int used, String question, String answer) {
        if (reservation == null) return;
        try {
            reservation.finish(used, question, answer);
        } catch (RuntimeException e) {
            log.warn("额度已占用，费用估算保存失败", e);
        }
    }

    private AgentResponse response(AssistantService.Turn turn) {
        AgentResult result = turn.result();
        return new AgentResponse(result.answer(), result.steps(), result.trace(), turn.conversationId());
    }
}
