package com.warehousecloud.wms;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Date;
import java.util.List;

/**
 * 纯 JVM 逻辑单元测试（不依赖 JUnit / Android / 设备）：
 *   javac -encoding UTF-8 -d out ExportSupport.java ExportEngine.java ExportLogicTest.java
 *   java -cp out com.warehousecloud.wms.ExportLogicTest
 */
public final class ExportLogicTest {
    private static int pass = 0;
    private static int fail = 0;

    private static void check(String name, boolean ok) {
        if (ok) {
            pass++;
            System.out.println("PASS " + name);
        } else {
            fail++;
            System.out.println("FAIL " + name);
        }
    }

    private static byte[] utf8(String s) {
        return s.getBytes(StandardCharsets.UTF_8);
    }

    public static void main(String[] args) throws Exception {
        testSanitizeName();
        testMimeWhitelist();
        testUniqueName();
        testCreateUniqueFile();
        testPendingMediaCommitAndCleanup();
        testLegacyFileWriteAndCleanup();
        System.out.println("\nResult: " + pass + " passed / " + fail + " failed");
        if (fail > 0) System.exit(1);
    }

    private static void testSanitizeName() {
        check("sanitize null/empty -> download",
            "download".equals(ExportSupport.sanitizeName(null))
                && "download".equals(ExportSupport.sanitizeName(""))
                && "download".equals(ExportSupport.sanitizeName("   "))
                && "download".equals(ExportSupport.sanitizeName("...")));
        check("sanitize strips path traversal characters",
            "_.._etc_passwd".equals(ExportSupport.sanitizeName("../../etc/passwd"))
                && !ExportSupport.sanitizeName("../../etc/passwd").contains("/")
                && !ExportSupport.sanitizeName("C:\\temp\\evil.txt").contains("\\")
                && !ExportSupport.sanitizeName("C:\\temp\\evil.txt").contains(":"));
        check("sanitize replaces reserved and control chars",
            "a_b_c_d.png".equals(ExportSupport.sanitizeName("a\nb\tc\u0000d.png"))
                && "x_y_z_.txt".equals(ExportSupport.sanitizeName("x:y*z?.txt"))
                && !ExportSupport.sanitizeName("a\rb").contains("\r"));
        check("sanitize normal filename keeps Chinese and extension",
            "每日报告-2026-12-24.png".equals(ExportSupport.sanitizeName(" 每日报告-2026-12-24.png ")));
        StringBuilder longBase = new StringBuilder();
        for (int i = 0; i < 200; i++) longBase.append('x');
        String truncated = ExportSupport.sanitizeName(longBase + ".png");
        check("sanitize truncates to 120 chars and keeps short extension",
            truncated.length() == ExportSupport.MAX_FILENAME_CHARS && truncated.endsWith(".png"));
        StringBuilder longExt = new StringBuilder();
        for (int i = 0; i < 140; i++) longExt.append('a');
        String noShortExt = ExportSupport.sanitizeName(longExt + ".abcdefghijklmnopq");
        check("sanitize truncates without keeping overlong extension",
            noShortExt.length() == ExportSupport.MAX_FILENAME_CHARS && !noShortExt.contains("."));
    }

    private static void testMimeWhitelist() {
        check("mime null/blank -> octet-stream",
            "application/octet-stream".equals(ExportSupport.normalizeAllowedMime(null))
                && "application/octet-stream".equals(ExportSupport.normalizeAllowedMime("  "))
                && "application/octet-stream".equals(ExportSupport.normalizeAllowedMime(" ; charset=utf-8")));
        check("mime lowercases and strips parameters",
            "image/png".equals(ExportSupport.normalizeAllowedMime(" IMAGE/PNG ; charset=binary"))
                && "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet".equals(
                    ExportSupport.normalizeAllowedMime("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")));
        check("mime allows image/export formats",
            "image/jpeg".equals(ExportSupport.normalizeAllowedMime("image/jpeg"))
                && "application/pdf".equals(ExportSupport.normalizeAllowedMime("application/pdf"))
                && "application/json".equals(ExportSupport.normalizeAllowedMime("application/json"))
                && "text/csv".equals(ExportSupport.normalizeAllowedMime("text/csv"))
                && "application/zip".equals(ExportSupport.normalizeAllowedMime("application/zip"))
                && "text/plain".equals(ExportSupport.normalizeAllowedMime("text/plain")));
        check("mime rejects executable/script types",
            ExportSupport.normalizeAllowedMime("text/html") == null
                && ExportSupport.normalizeAllowedMime("image/svg+xml") == null
                && ExportSupport.normalizeAllowedMime("application/x-msdownload") == null
                && ExportSupport.normalizeAllowedMime("application/javascript") == null
                && ExportSupport.normalizeAllowedMime("text/x-java-source") == null);
    }

    private static void testUniqueName() {
        Date fixed = new Date(1700000000000L);
        String withExt = ExportSupport.uniqueName("每日报告.png", fixed);
        String noExt = ExportSupport.uniqueName("report", fixed);
        String tailDot = ExportSupport.uniqueName("name.", fixed);
        check("uniqueName inserts timestamp before extension",
            withExt.matches("每日报告-\\d{8}-\\d{6}\\.png"));
        check("uniqueName appends timestamp when no extension",
            noExt.matches("report-\\d{8}-\\d{6}"));
        check("uniqueName treats trailing dot as extensionless",
            tailDot.matches("name\\.-\\d{8}-\\d{6}"));
    }

    private static void testCreateUniqueFile() throws Exception {
        File dir = Files.createTempDirectory("wms-export-support-").toFile();
        try {
            String name = "报表-20261227-120000.xlsx";
            File a = ExportSupport.createUniqueFile(dir, name);
            Files.write(a.toPath(), utf8("first"));
            File b = ExportSupport.createUniqueFile(dir, name);
            Files.write(b.toPath(), utf8("second"));
            File c = ExportSupport.createUniqueFile(dir, name);
            check("createUniqueFile keeps first file and allocates -1/-2 on collision",
                a.getName().equals(name)
                    && b.getName().equals("报表-20261227-120000-1.xlsx")
                    && c.getName().equals("报表-20261227-120000-2.xlsx")
                    && Arrays.equals(Files.readAllBytes(a.toPath()), utf8("first"))
                    && Arrays.equals(Files.readAllBytes(b.toPath()), utf8("second")));
            File noExt1 = ExportSupport.createUniqueFile(dir, "plain");
            File noExt2 = ExportSupport.createUniqueFile(dir, "plain");
            check("createUniqueFile handles collision without extension",
                noExt1.getName().equals("plain") && noExt2.getName().equals("plain-1"));
            boolean rejected = true;
            for (String bad : new String[]{"../evil.txt", "sub/evil.txt", "sub\\evil.txt", "..", ".", "", null}) {
                try {
                    ExportSupport.createUniqueFile(dir, bad);
                    rejected = false;
                } catch (IOException expected) {
                    // expected
                }
            }
            check("createUniqueFile rejects unsafe names and path separators", rejected);
        } finally {
            deleteTree(dir);
        }
    }

    private static final class FakeMedia implements ExportEngine.PendingMedia {
        final List<String> events = new ArrayList<String>();
        final ByteArrayOutputStream written = new ByteArrayOutputStream();
        final Object handle = new Object();
        final String failure;
        final boolean deleteThrows;

        FakeMedia(String failure, boolean deleteThrows) {
            this.failure = failure;
            this.deleteThrows = deleteThrows;
        }

        @Override public Object insert() throws Exception {
            events.add("insert");
            if ("insert-null".equals(failure)) return null;
            if ("insert-throw".equals(failure)) throw new IOException("insert failed");
            return handle;
        }

        @Override public OutputStream open(Object h) throws Exception {
            events.add("open");
            if ("open-throw".equals(failure)) throw new IOException("open failed");
            if ("open-null".equals(failure)) return null;
            return new OutputStream() {
                @Override public void write(int b) throws IOException {
                    if ("write".equals(failure) || "write-null".equals(failure)) throw new IOException("disk full");
                    events.add("write");
                    written.write(b);
                }
                @Override public void write(byte[] b, int off, int len) throws IOException {
                    events.add("write");
                    if ("write".equals(failure) || "write-null".equals(failure)) throw new IOException("disk full");
                    if ("write-partial".equals(failure)) {
                        written.write(b, off, Math.max(1, len / 2));
                        throw new IOException("disk full after partial write");
                    }
                    written.write(b, off, len);
                }
                @Override public void flush() throws IOException {
                    events.add("flush");
                    if ("flush".equals(failure)) throw new IOException("flush failed");
                }
                @Override public void close() throws IOException {
                    events.add("close");
                    if ("close".equals(failure)) throw new IOException("close failed");
                }
            };
        }

        @Override public int publish(Object h) throws Exception {
            events.add("publish");
            if ("publish-throw".equals(failure)) throw new IOException("update failed");
            if ("publish-zero".equals(failure)) return 0;
            return 1;
        }

        @Override public void delete(Object h) throws Exception {
            events.add("delete:" + (h == handle));
            if (deleteThrows) throw new IOException("delete failed");
        }
    }

    private static boolean hasEvent(FakeMedia m, String event) {
        return m.events.contains(event);
    }

    private static void testPendingMediaCommitAndCleanup() {
        byte[] data = utf8("hello-export");

        FakeMedia ok = new FakeMedia(null, false);
        boolean saved = ExportEngine.savePending(ok, data);
        check("pending success order: insert -> open -> write -> flush -> close -> publish, no delete",
            saved && ok.events.equals(Arrays.asList("insert", "open", "write", "flush", "close", "publish"))
                && Arrays.equals(ok.written.toByteArray(), data));

        FakeMedia insertNull = new FakeMedia("insert-null", false);
        check("pending insert null -> false without open/publish/delete",
            !ExportEngine.savePending(insertNull, data)
                && insertNull.events.equals(Arrays.asList("insert")));

        FakeMedia insertThrow = new FakeMedia("insert-throw", false);
        check("pending insert throw -> false without delete",
            !ExportEngine.savePending(insertThrow, data)
                && insertThrow.events.equals(Arrays.asList("insert")));

        FakeMedia openThrow = new FakeMedia("open-throw", false);
        check("pending open throw -> delete newly inserted URI, never publish",
            !ExportEngine.savePending(openThrow, data)
                && openThrow.events.equals(Arrays.asList("insert", "open", "delete:true")));

        FakeMedia openNull = new FakeMedia("open-null", false);
        check("pending open null -> delete newly inserted URI, never publish",
            !ExportEngine.savePending(openNull, data)
                && openNull.events.equals(Arrays.asList("insert", "open", "delete:true")));

        FakeMedia writeFail = new FakeMedia("write-partial", false);
        check("pending write failure -> close stream, delete URI, never publish",
            !ExportEngine.savePending(writeFail, data)
                && writeFail.events.equals(Arrays.asList("insert", "open", "write", "close", "delete:true"))
                && !hasEvent(writeFail, "publish"));

        FakeMedia flushFail = new FakeMedia("flush", false);
        check("pending flush failure -> close, delete URI, never publish",
            !ExportEngine.savePending(flushFail, data)
                && flushFail.events.equals(Arrays.asList("insert", "open", "write", "flush", "close", "delete:true"))
                && !hasEvent(flushFail, "publish"));

        FakeMedia closeFail = new FakeMedia("close", false);
        check("pending close failure -> delete URI, never publish",
            !ExportEngine.savePending(closeFail, data)
                && closeFail.events.equals(Arrays.asList("insert", "open", "write", "flush", "close", "delete:true"))
                && !hasEvent(closeFail, "publish"));

        FakeMedia publishThrow = new FakeMedia("publish-throw", false);
        check("pending publish throw -> delete URI",
            !ExportEngine.savePending(publishThrow, data)
                && publishThrow.events.equals(Arrays.asList("insert", "open", "write", "flush", "close", "publish", "delete:true")));

        FakeMedia publishZero = new FakeMedia("publish-zero", false);
        check("pending publish updates 0 rows -> treated as failure and deletes URI",
            !ExportEngine.savePending(publishZero, data)
                && publishZero.events.equals(Arrays.asList("insert", "open", "write", "flush", "close", "publish", "delete:true")));

        FakeMedia deleteFails = new FakeMedia("write", true);
        check("pending cleanup failure is contained (still returns false)",
            !ExportEngine.savePending(deleteFails, data)
                && hasEvent(deleteFails, "delete:true"));
    }

    private static void testLegacyFileWriteAndCleanup() throws Exception {
        File dir = Files.createTempDirectory("wms-export-legacy-").toFile();
        try {
            byte[] data = utf8("legacy-content");
            File first = ExportEngine.writeLegacyFile(dir, "盘点表.xlsx", data);
            File second = ExportEngine.writeLegacyFile(dir, "盘点表.xlsx", utf8("second-content"));
            check("legacy write creates new file and never overwrites existing name",
                first.getName().equals("盘点表.xlsx")
                    && second.getName().equals("盘点表-1.xlsx")
                    && Arrays.equals(Files.readAllBytes(first.toPath()), data)
                    && Arrays.equals(Files.readAllBytes(second.toPath()), utf8("second-content")));

            File before = ExportEngine.writeLegacyFile(dir, "existing.bin", utf8("keep-me"));

            ExportEngine.StreamOpener openFail = new ExportEngine.StreamOpener() {
                @Override public OutputStream open(File file) throws IOException {
                    throw new IOException("open failed");
                }
            };
            boolean threw = false;
            try { ExportEngine.writeLegacyFile(dir, "open-fail.bin", data, openFail); }
            catch (IOException expected) { threw = true; }
            check("legacy open failure -> delete newly created placeholder file",
                threw && !new File(dir, "open-fail.bin").exists());

            ExportEngine.StreamOpener openNull = new ExportEngine.StreamOpener() {
                @Override public OutputStream open(File file) throws IOException { return null; }
            };
            threw = false;
            try { ExportEngine.writeLegacyFile(dir, "open-null.bin", data, openNull); }
            catch (IOException expected) { threw = true; }
            check("legacy null stream -> delete newly created placeholder file",
                threw && !new File(dir, "open-null.bin").exists());

            ExportEngine.StreamOpener partialWrite = new ExportEngine.StreamOpener() {
                @Override public OutputStream open(File file) throws IOException {
                    final FileOutputStream inner = new FileOutputStream(file);
                    return new OutputStream() {
                        private boolean first = true;
                        @Override public void write(int b) throws IOException { inner.write(b); }
                        @Override public void write(byte[] b, int off, int len) throws IOException {
                            if (first) {
                                first = false;
                                inner.write(b, off, Math.max(1, len / 2));
                                inner.flush();
                                throw new IOException("disk full");
                            }
                            inner.write(b, off, len);
                        }
                        @Override public void flush() throws IOException { inner.flush(); }
                        @Override public void close() throws IOException { inner.close(); }
                    };
                }
            };
            threw = false;
            try { ExportEngine.writeLegacyFile(dir, "partial.bin", data, partialWrite); }
            catch (IOException expected) { threw = true; }
            File partial = new File(dir, "partial.bin");
            check("legacy write failure -> delete this attempt's partial file, keep existing files",
                threw && !partial.exists()
                    && Arrays.equals(Files.readAllBytes(before.toPath()), utf8("keep-me")));

            ExportEngine.StreamOpener closeFail = new ExportEngine.StreamOpener() {
                @Override public OutputStream open(File file) throws IOException {
                    final FileOutputStream inner = new FileOutputStream(file);
                    return new OutputStream() {
                        @Override public void write(int b) throws IOException { inner.write(b); }
                        @Override public void write(byte[] b, int off, int len) throws IOException { inner.write(b, off, len); }
                        @Override public void flush() throws IOException { inner.flush(); }
                        @Override public void close() throws IOException { inner.close(); throw new IOException("close failed"); }
                    };
                }
            };
            threw = false;
            try { ExportEngine.writeLegacyFile(dir, "close-fail.bin", data, closeFail); }
            catch (IOException expected) { threw = true; }
            check("legacy close failure -> delete this attempt's file",
                threw && !new File(dir, "close-fail.bin").exists());
        } finally {
            deleteTree(dir);
        }
    }

    private static void deleteTree(File file) {
        if (file == null || !file.exists()) return;
        File[] children = file.listFiles();
        if (children != null) {
            for (File child : children) deleteTree(child);
        }
        //noinspection ResultOfMethodCallIgnored
        file.delete();
    }
}
