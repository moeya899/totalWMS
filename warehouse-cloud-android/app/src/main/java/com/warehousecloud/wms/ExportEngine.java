package com.warehousecloud.wms;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.OutputStream;

/**
 * 导出落盘事务（不含 Android 依赖，便于 JVM 单测逐条核对失败清理顺序）。
 *
 * API 29+：由调用方在 insert 时写 IS_PENDING=1；本类保证 close/flush 完整成功后才 publish(IS_PENDING=0)，
 * 任何失败都 delete 本次新建的 URI（包括 open、write、close、publish 失败）。
 * API < 29：由 ExportSupport.createUniqueFile 新建本次独占文件，写/刷盘/sync/关闭失败时删除本次半成品。
 */
final class ExportEngine {
    private ExportEngine() {}

    interface PendingMedia {
        /** 插入一条 IS_PENDING=1 的记录，返回本次新建的句柄；失败返回 null。 */
        Object insert() throws Exception;
        OutputStream open(Object handle) throws Exception;
        /** 清除 IS_PENDING，返回实际更新行数。 */
        int publish(Object handle) throws Exception;
        void delete(Object handle) throws Exception;
    }

    interface StreamOpener {
        OutputStream open(File file) throws IOException;
    }

    private static final StreamOpener DEFAULT_OPENER = new StreamOpener() {
        @Override public OutputStream open(File file) throws IOException {
            return new FileOutputStream(file);
        }
    };

    static boolean savePending(PendingMedia target, byte[] bytes) {
        Object handle = null;
        try {
            handle = target.insert();
            if (handle == null) return false;
            OutputStream os = target.open(handle);
            if (os == null) throw new IOException("open failed");
            try {
                os.write(bytes);
                os.flush();
            } finally {
                os.close();
            }
            // 只有“写入并关闭成功”之后才允许发布；更新 0 行也视为失败并清理。
            if (target.publish(handle) <= 0) throw new IOException("publish failed");
            return true;
        } catch (Exception e) {
            if (handle != null) {
                try { target.delete(handle); } catch (Exception ignored) {}
            }
            return false;
        }
    }

    static File writeLegacyFile(File dir, String name, byte[] bytes) throws IOException {
        return writeLegacyFile(dir, name, bytes, DEFAULT_OPENER);
    }

    static File writeLegacyFile(File dir, String name, byte[] bytes, StreamOpener opener) throws IOException {
        File out = ExportSupport.createUniqueFile(dir, name);
        boolean committed = false;
        try {
            OutputStream os = opener.open(out);
            if (os == null) throw new IOException("open failed");
            try {
                os.write(bytes);
                os.flush();
                if (os instanceof FileOutputStream) ((FileOutputStream) os).getFD().sync();
            } finally {
                os.close();
            }
            committed = true;
            return out;
        } finally {
            if (!committed) {
                try { out.delete(); } catch (Exception ignored) {}
            }
        }
    }
}
