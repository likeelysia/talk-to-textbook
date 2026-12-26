package io.github.likeelysia.formalagent.conversation;

import com.fasterxml.jackson.databind.ObjectMapper;
import io.github.likeelysia.formalagent.config.AppConfig;
import io.github.likeelysia.formalagent.exception.AgentException;
import java.io.IOException;
import java.nio.channels.FileChannel;
import java.nio.file.Files;
import java.nio.file.NoSuchFileException;
import java.nio.file.StandardCopyOption;
import java.nio.file.StandardOpenOption;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;
import java.util.Optional;
import java.util.UUID;
import java.util.function.UnaryOperator;
import java.util.stream.Stream;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.stereotype.Component;

/**
 * 会话落盘:一个会话一个 JSON 文件,外加一份 index.json(侧栏列表)。
 *
 * <pre>
 *   data/conversations/
 *     index.json      ← 只有"档案":id / 标题 / 时间 / 条数
 *     default.json    ← 默认会话(第一次打开就是它)
 *     3f9c1a....json  ← 新建的会话
 * </pre>
 *
 * <p><b>为什么用 JSON 而不是 {@code .bin}</b>:老的 {@code SessionStore} 用 Java 原生序列化,
 * 那是学"序列化机制"用的 —— 它把类的结构焊死在字节流里,加字段/改包名都容易读不出来,
 * 而且只有 Java 能读。会话和记忆是<b>要长期演进、要能被人看懂、将来还要搬进数据库</b>的数据,
 * 所以走 JSON。老的 {@code SessionStore} 保留不动(CLI 还在用)。
 *
 * <p><b>并发</b>:Web 是多线程的 —— 两个人(或两个标签页)同时发消息,就会有"同时读改写同一个文件"。
 * 这里用一把锁把"读 → 改 → 写"整个包住,宁可慢一点点也不丢消息。
 * (单机自用足够;真要多进程,那就该换数据库了。)
 */
@Component
public class ConversationStore {

    private static final Logger log = LoggerFactory.getLogger(ConversationStore.class);

    private static final String INDEX_FILE = "index.json";
    private static final String SUFFIX = ".json";

    /** 合法的会话 id:纯 ASCII 字母数字下划线短横 —— 顺带把 {@code ../} 这种路径穿越挡在门外。 */
    private static final String ID_PATTERN = "[A-Za-z0-9_-]{1,40}";

    private final ObjectMapper mapper;
    private final Path dir;

    /** 一把锁:所有"读改写"都在它里面完成。 */
    private final Object lock = new Object();

    @Autowired
    public ConversationStore(ObjectMapper mapper, AppConfig config) {
        this(mapper, Path.of(config.conversation().dir()));
    }

    /** 测试用:直接指定目录(临时目录),不背包也起得来。 */
    public ConversationStore(ObjectMapper mapper, Path dir) {
        this.mapper = mapper;
        this.dir = dir;
    }

    // ==================== 读 ====================

    /** 全部会话的档案,按"最近更新"在前排序。 */
    public List<ConversationMeta> list() {
        synchronized (lock) {
            return readIndex().conversations().stream()
                    .sorted(Comparator.comparingLong(ConversationMeta::updatedAt).reversed()
                            .thenComparing(ConversationMeta::id))
                    .toList();
        }
    }

    /** 读一个会话的全文。 */
    public Optional<Conversation> load(String id) {
        synchronized (lock) {
            return Optional.ofNullable(read(id));
        }
    }

    // ==================== 写 ====================

    /** 没有就建、有就返回(默认会话的 bootstrap 用它,所以反复调用也安全)。 */
    public Conversation ensure(String id, String title) {
        synchronized (lock) {
            Conversation existing = read(id);
            if (existing != null) {
                return existing;
            }
            Conversation created = Conversation.of(id, title);
            write(created);
            return created;
        }
    }

    /** 新建一个会话(id 自动生成)。 */
    public Conversation create(String title) {
        synchronized (lock) {
            Conversation created = Conversation.of(newId(), title);
            write(created);
            return created;
        }
    }

    /**
     * "读 → 改 → 写"一把梭:改会话的唯一入口。
     *
     * <p>为什么不暴露 {@code save(Conversation)} 让调用方自己读改写?
     * 那样两个并发请求会互相覆盖(经典的 lost update)。锁在里面,调用方就不用操心。
     */
    public Conversation update(String id, UnaryOperator<Conversation> mutator) {
        synchronized (lock) {
            Conversation existing = read(id);
            if (existing == null) {
                throw new AgentException("会话不存在:" + id);
            }
            Conversation updated = mutator.apply(existing);
            write(updated);
            return updated;
        }
    }

    /** 删除会话(文件 + 档案一起删)。默认会话不允许删。 */
    public void delete(String id) {
        synchronized (lock) {
            pathOf(id);                                   // 先验 id 合法(顺带挡路径穿越)
            if (Conversation.DEFAULT_ID.equals(id)) {
                throw new AgentException("默认对话不能删除");
            }
            try {
                Files.deleteIfExists(dir.resolve(id + SUFFIX + ".bak"));
                Files.deleteIfExists(pathOf(id));
            } catch (IOException e) {
                throw new AgentException("删除会话失败:" + e.getMessage());
            }
            writeIndexFile(readIndex().conversations().stream()
                    .filter(m -> !m.id().equals(id))
                    .toList());
        }
    }

    // ==================== 内部:单文件读写 ====================

    static final class Unreadable extends AgentException {
        Unreadable(String id, IOException cause) {
            super("会话 " + id + " 读取失败，原文件已保留，请检查或从备份恢复。", cause);
        }
    }

    /** 只有确认不存在才能建档。读失败、截断、错误 id 都不能按空对话处理。 */
    private Conversation read(String id) {
        Path file = pathOf(id);
        try {
            Conversation parsed = mapper.readerFor(Conversation.class)
                    .with(com.fasterxml.jackson.databind.DeserializationFeature.FAIL_ON_TRAILING_TOKENS)
                    .readValue(Files.readString(file));
            if (parsed == null || !id.equals(parsed.id())) throw new IOException("会话编号不匹配");
            return parsed;
        } catch (NoSuchFileException missing) {
            if (Files.notExists(file, java.nio.file.LinkOption.NOFOLLOW_LINKS)) return null;
            throw new Unreadable(id, missing);
        } catch (IOException e) {
            throw new Unreadable(id, e);
        }
    }

    private void writeAtomically(Path target, Object value) throws IOException {
        Files.createDirectories(dir);
        Path tmp = Files.createTempFile(dir, target.getFileName().toString(), ".tmp");
        try {
            mapper.writerWithDefaultPrettyPrinter().writeValue(tmp.toFile(), value);
            try (FileChannel channel = FileChannel.open(tmp, StandardOpenOption.WRITE)) {
                channel.force(true);
            }
            if (value instanceof Conversation conversation) {
                Conversation check = mapper.readValue(tmp.toFile(), Conversation.class);
                if (!conversation.equals(check)) throw new IOException("会话写入校验失败");
                if (Files.exists(target)) {
                    Path backup = Files.createTempFile(dir, "previous-", ".tmp");
                    try {
                        Files.copy(target, backup, StandardCopyOption.REPLACE_EXISTING);
                        Files.move(backup, target.resolveSibling(target.getFileName() + ".bak"),
                                StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING);
                    } finally {
                        Files.deleteIfExists(backup);
                    }
                }
            }
            // 同目录原子替换。不支持原子移动时保留旧文件并返回错误。
            Files.move(tmp, target, StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING);
        } finally {
            Files.deleteIfExists(tmp);
        }
    }

    private void write(Conversation conversation) {
        try {
            writeAtomically(pathOf(conversation.id()), conversation);
            updateIndex(conversation.meta());
        } catch (IOException e) {
            throw new AgentException("会话保存失败，原记录已保留", e);
        }
    }

    // ==================== 内部:index.json ====================

    private ConversationIndex readIndex() {
        Path file = dir.resolve(INDEX_FILE);
        if (!Files.exists(file)) {
            return rebuildIndex();                        // 第一次运行 / 被人删了 → 扫盘重建
        }
        try {
            ConversationIndex index = mapper.readValue(Files.readString(file), ConversationIndex.class);
            return index == null ? rebuildIndex() : index;
        } catch (IOException e) {
            log.warn("index.json 读不出来({}),改为扫盘重建", e.getMessage());
            return rebuildIndex();
        }
    }

    /** 把某个会话的档案写进 index(有就替换、没有就追加)。 */
    private void updateIndex(ConversationMeta meta) {
        List<ConversationMeta> metas = new ArrayList<>(readIndex().conversations());
        if (meta == null || meta.id() == null) return;
        metas.removeIf(m -> meta.id().equals(m.id()));
        metas.add(meta);
        writeIndexFile(metas);
    }

    /** 兜底:index.json 没了/坏了,就扫目录里所有会话文件重建一份。 */
    private ConversationIndex rebuildIndex() {
        List<ConversationMeta> metas = scan(false);
        writeIndexFile(metas);
        return new ConversationIndex(metas);
    }

    /** 清空前按正文复核实际成员。索引可能在上次异常退出时未同步。 */
    List<ConversationMeta> checkedSnapshot() {
        synchronized (lock) {
            return scan(true);
        }
    }

    private List<ConversationMeta> scan(boolean strict) {
        List<ConversationMeta> metas = new ArrayList<>();
        if (Files.notExists(dir)) return metas;
        try (Stream<Path> files = Files.list(dir)) {
            for (Path file : files.toList()) {
                String name = file.getFileName().toString();
                if (!name.endsWith(SUFFIX) || name.equals(INDEX_FILE) || name.equals("owners.json")) continue;
                String id = name.substring(0, name.length() - SUFFIX.length());
                if (!id.matches(ID_PATTERN)) continue;
                try {
                    Conversation found = read(id);
                    if (found != null) metas.add(found.meta());
                } catch (Unreadable e) {
                    if (strict) throw e;
                    log.warn("重建索引时跳过不可读的会话 {}", id);
                }
            }
        } catch (IOException e) {
            throw new AgentException("无法读取会话目录，原记录已保留", e);
        }
        return metas;
    }

    private void writeIndexFile(List<ConversationMeta> metas) {
        try {
            writeAtomically(dir.resolve(INDEX_FILE), new ConversationIndex(metas));
        } catch (IOException e) {
            log.warn("写 index.json 失败:{}", e.getMessage());   // 列表坏掉不等于聊天不能用
        }
    }

    // ==================== 内部:小工具 ====================

    private Path pathOf(String id) {
        if (id == null || !id.matches(ID_PATTERN) || "index".equalsIgnoreCase(id) || "owners".equalsIgnoreCase(id)) {
            throw new AgentException("非法的会话 id:" + id);
        }
        return dir.resolve(id + SUFFIX);
    }

    private static String newId() {
        return "c" + UUID.randomUUID().toString().replace("-", "").substring(0, 12);
    }
}
