package com.warehousecloud.wms;

import java.io.File;
import java.io.IOException;
import java.util.Date;
import java.text.SimpleDateFormat;
import java.util.Locale;

/**
 * 纯 Java 的文件名 / MIME 规则，不依赖 Android API：
 * 既能被 MainActivity 复用，也能直接在普通 JVM 上做单元测试。
 */
final class ExportSupport {
    static final int MAX_FILENAME_CHARS = 120;
    private static final int MAX_COLLISION_SUFFIX = 9999;

    private ExportSupport() {}

    static String sanitizeName(String name) {
        String n = (name == null ? "" : name).trim();
        // 路径分隔符、Windows 保留字符及全部控制字符统一替换；去掉前导点，避免隐藏文件或 "."/".."。
        n = n.replaceAll("[\\\\/:*?\"<>|\\p{Cntrl}]", "_");
        while (n.startsWith(".")) n = n.substring(1);
        if (n.length() == 0) n = "download";
        if (n.length() > MAX_FILENAME_CHARS) {
            int dot = n.lastIndexOf('.');
            String ext = (dot > 0 && n.length() - dot <= 16) ? n.substring(dot) : "";
            int baseLen = Math.max(1, MAX_FILENAME_CHARS - ext.length());
            n = n.substring(0, baseLen) + ext;
        }
        return n;
    }

        // 页面传入的 MIME 不可信：仅放行 VIRTUOSA_ 实际导出所需的类型（以及无扩展名二进制兜底）。
    static String normalizeAllowedMime(String mime) {
        if (mime == null) return "application/octet-stream";
        String type = mime.trim().toLowerCase(Locale.ROOT);
        int semi = type.indexOf(';');
        if (semi >= 0) type = type.substring(0, semi).trim();
        if (type.isEmpty()) return "application/octet-stream";
        if (type.equals("image/png") || type.equals("image/jpeg") || type.equals("image/jpg")
            || type.equals("image/gif") || type.equals("image/webp") || type.equals("image/bmp")) {
            return type;
        }
        if (type.equals("application/pdf") || type.equals("application/json")
            || type.equals("application/zip") || type.equals("application/x-zip-compressed")
            || type.equals("application/octet-stream") || type.equals("text/csv")
            || type.equals("application/csv") || type.equals("text/plain")
            || type.equals("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")
            || type.equals("application/vnd.ms-excel")) {
            return type;
        }
        return null;
    }

    /** 同一秒内重复导出时先在文件名里带时间戳；真正的重名冲突由 createUniqueFile / MediaStore 继续消解。 */
    static String uniqueName(String name, Date now) {
        String stamp = new SimpleDateFormat("yyyyMMdd-HHmmss", Locale.ROOT)
            .format(now == null ? new Date() : now);
        int dot = name.lastIndexOf('.');
        if (dot > 0 && dot < name.length() - 1) {
            return name.substring(0, dot) + "-" + stamp + name.substring(dot);
        }
        return name + "-" + stamp;
    }

    /**
     * 旧系统（API < 29）落盘：用 createNewFile 原子占位，绝不覆盖既有文件；
     * 重名依次尝试 name-1.ext、name-2.ext…；拒绝任何带路径分隔符 / 空字节 / "." / ".." 的名字。
     */
    static File createUniqueFile(File dir, String name) throws IOException {
        if (dir == null) throw new IOException("dir is null");
        if (name == null || name.isEmpty() || name.equals(".") || name.equals("..")
            || name.indexOf('/') >= 0 || name.indexOf('\\') >= 0 || name.indexOf('\0') >= 0) {
            throw new IOException("unsafe filename");
        }
        File out = new File(dir, name);
        if (out.createNewFile()) return out;
        int dot = name.lastIndexOf('.');
        boolean hasExt = dot > 0 && dot < name.length() - 1;
        String base = hasExt ? name.substring(0, dot) : name;
        String ext = hasExt ? name.substring(dot) : "";
        for (int i = 1; i <= MAX_COLLISION_SUFFIX; i++) {
            out = new File(dir, base + "-" + i + ext);
            if (out.createNewFile()) return out;
        }
        throw new IOException("too many files with the same name");
    }
}
