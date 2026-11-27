package com.livephototools.app;

import android.content.ContentResolver;
import android.content.ContentValues;
import android.media.MediaScannerConnection;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.MediaStore;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;

@CapacitorPlugin(name = "GallerySaver")
public class GallerySaverPlugin extends Plugin {

    @PluginMethod
    public void saveMotionPhoto(PluginCall call) {
        String sourceUriStr = call.getString("uri");
        String filename = call.getString("filename", "MVIMG_LIVE.jpg");

        if (sourceUriStr == null || sourceUriStr.isEmpty()) {
            call.reject("Missing source file uri");
            return;
        }

        try {
            Uri sourceUri = Uri.parse(sourceUriStr);
            File sourceFile = new File(sourceUri.getPath());
            if (!sourceFile.exists()) {
                call.reject("Source cache file not found: " + sourceUriStr);
                return;
            }

            String savedPath;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                ContentResolver resolver = getContext().getContentResolver();
                ContentValues values = new ContentValues();
                values.put(MediaStore.Images.Media.DISPLAY_NAME, filename);
                values.put(MediaStore.Images.Media.MIME_TYPE, "image/jpeg");
                values.put(MediaStore.Images.Media.RELATIVE_PATH, Environment.DIRECTORY_DCIM + "/Camera");
                values.put(MediaStore.Images.Media.IS_PENDING, 1);

                Uri targetUri = resolver.insert(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, values);
                if (targetUri == null) {
                    call.reject("Failed to create MediaStore entry");
                    return;
                }

                try (InputStream in = new FileInputStream(sourceFile);
                     OutputStream out = resolver.openOutputStream(targetUri)) {
                    if (out == null) {
                        call.reject("Failed to open MediaStore output stream");
                        return;
                    }
                    byte[] buffer = new byte[65536];
                    int len;
                    while ((len = in.read(buffer)) != -1) {
                        out.write(buffer, 0, len);
                    }
                    out.flush();
                }

                ContentValues doneValues = new ContentValues();
                doneValues.put(MediaStore.Images.Media.IS_PENDING, 0);
                resolver.update(targetUri, doneValues, null, null);
                savedPath = "DCIM/Camera/" + filename;
            } else {
                File dcimDir = new File(
                    Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DCIM),
                    "Camera"
                );
                if (!dcimDir.exists()) {
                    dcimDir.mkdirs();
                }
                File outFile = new File(dcimDir, filename);
                try (InputStream in = new FileInputStream(sourceFile);
                     OutputStream out = new FileOutputStream(outFile)) {
                    byte[] buffer = new byte[65536];
                    int len;
                    while ((len = in.read(buffer)) != -1) {
                        out.write(buffer, 0, len);
                    }
                    out.flush();
                }
                MediaScannerConnection.scanFile(
                    getContext(),
                    new String[]{outFile.getAbsolutePath()},
                    new String[]{"image/jpeg"},
                    null
                );
                savedPath = outFile.getAbsolutePath();
            }

            JSObject ret = new JSObject();
            ret.put("path", savedPath);
            call.resolve(ret);
        } catch (Exception e) {
            call.reject("Failed to save to gallery: " + e.getMessage(), e);
        }
    }
}
