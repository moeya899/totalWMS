package com.warehousecloud.wms;

import android.system.Os;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;

/**
 * 手机端拣货进度的本机原子存储。
 *
 * 写入顺序：临时文件 -> write/flush -> FileDescriptor.sync() -> Os.rename 原子替换 -> 目录 fsync。
 * 进程在任意时刻被杀，只会留下完整的旧版本或完整的新版本，不会读到写了一半的 JSON。
 */
final class PickingStore {
    private static final String FILE_NAME = "state-v1.json";
    private static final String TEMP_NAME = "state-v1.json.tmp";
    private static final int MAX_BYTES = 512 * 1024;

    private final File dir;

    PickingStore(File dir) {
        this.dir = dir;
    }

    synchronized String load() {
        File target = new File(dir, FILE_NAME);
        if (!target.isFile()) return "";
        long length = target.length();
        if (length <= 0 || length > MAX_BYTES) return "";
        try (FileInputStream in = new FileInputStream(target);
             ByteArrayOutputStream out = new ByteArrayOutputStream()) {
            byte[] buffer = new byte[8192];
            int read;
            int total = 0;
            while ((read = in.read(buffer)) != -1) {
                total += read;
                if (total > MAX_BYTES) return "";
                out.write(buffer, 0, read);
            }
            return new String(out.toByteArray(), StandardCharsets.UTF_8);
        } catch (Exception e) {
            return "";
        }
    }

    synchronized boolean save(String json) {
        if (json == null || json.isEmpty()) return false;
        // 字符数不超过上限才继续编码，先挡住异常大的 JS 字符串。
        if (json.length() > MAX_BYTES) return false;
        byte[] bytes = json.getBytes(StandardCharsets.UTF_8);
        if (bytes.length == 0 || bytes.length > MAX_BYTES) return false;
        if (!dir.isDirectory() && !dir.mkdirs() && !dir.isDirectory()) return false;

        File target = new File(dir, FILE_NAME);
        File temp = new File(dir, TEMP_NAME);
        try (FileOutputStream out = new FileOutputStream(temp)) {
            out.write(bytes);
            out.flush();
            out.getFD().sync();
        } catch (Exception e) {
            temp.delete();
            return false;
        }

        try {
            // POSIX rename：同一目录内原子替换已有目标文件。
            Os.rename(temp.getAbsolutePath(), target.getAbsolutePath());
        } catch (Exception e) {
            temp.delete();
            return false;
        }

        // 尽力把目录项也刷入磁盘；部分文件系统不支持目录 fsync，失败不影响已原子替换的结果。
        try (FileInputStream directory = new FileInputStream(dir)) {
            directory.getFD().sync();
        } catch (Exception ignored) {
        }
        return true;
    }
}
