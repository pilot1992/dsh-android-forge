package dev.dsh.appstudio;

import android.content.Context;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;

/**
 * Minimal debug scene bridge for a native Android app.
 *
 * This file is a template, not a runtime dependency. Copy it into the debug
 * source set, call {@link #publish(Context, String)} whenever the app's
 * navigation/selection/scroll state changes, and call
 * {@link #consumeResume(Context)} once during startup. The JSON shape is owned
 * by the app; App Studio only stores and validates the document.
 *
 * Do not ship this in release builds; keep it in `src/debug`.
 */
public final class AppStudioScene {
    private static final String SCENE = "appstudio-scene.json";
    private static final String RESUME = "appstudio-resume.json";

    private AppStudioScene() {
    }

    /** Atomically publish the current scene document. */
    public static void publish(Context context, String json) {
        if (context == null || json == null) return;
        File directory = context.getFilesDir();
        File temporary = new File(directory, SCENE + ".tmp");
        File target = new File(directory, SCENE);
        try (FileOutputStream output = new FileOutputStream(temporary)) {
            output.write(json.getBytes(StandardCharsets.UTF_8));
            output.getFD().sync();
        } catch (Exception ignored) {
            return;
        }
        if (!temporary.renameTo(target)) {
            // Android's filesystem usually allows atomic rename within the same
            // directory; a fallback copy keeps the bridge useful on odd devices.
            try (FileInputStream input = new FileInputStream(temporary);
                 FileOutputStream output = new FileOutputStream(target)) {
                byte[] buffer = new byte[8192];
                int read;
                while ((read = input.read(buffer)) > 0) output.write(buffer, 0, read);
            } catch (Exception ignored) {
                // Best effort: the scene is a debug aid, not app data.
            }
            temporary.delete();
        }
    }

    /** Read and delete the one-shot resume document, or return null. */
    public static String consumeResume(Context context) {
        if (context == null) return null;
        File resume = new File(context.getFilesDir(), RESUME);
        if (!resume.isFile()) return null;
        try (FileInputStream input = new FileInputStream(resume)) {
            byte[] bytes = new byte[(int) resume.length()];
            int offset = 0;
            while (offset < bytes.length) {
                int read = input.read(bytes, offset, bytes.length - offset);
                if (read < 0) break;
                offset += read;
            }
            return new String(bytes, 0, offset, StandardCharsets.UTF_8);
        } catch (Exception error) {
            return null;
        } finally {
            resume.delete();
        }
    }
}
