package com.livephototools.app;

import android.Manifest;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Intent;
import android.media.MediaScannerConnection;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.MediaStore;
import android.provider.Settings;
import android.util.Base64;

import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;

@CapacitorPlugin(
    name = "GallerySaver",
    permissions = {
        @Permission(
            alias = "storage",
            strings = {
                Manifest.permission.READ_EXTERNAL_STORAGE,
                Manifest.permission.WRITE_EXTERNAL_STORAGE
            }
        )
    }
)
public class GallerySaverPlugin extends Plugin {

    @PluginMethod
    public void getDeviceInfo(PluginCall call) {
        String brand = Build.BRAND != null ? Build.BRAND : "";
        String manufacturer = Build.MANUFACTURER != null ? Build.MANUFACTURER : "";
        boolean isHarmonyOS = false;

        try {
            Class<?> buildEx = Class.forName("com.huawei.system.BuildEx");
            Object osBrand = buildEx.getMethod("getOsBrand").invoke(null);
            if (osBrand != null && "harmony".equalsIgnoreCase(osBrand.toString())) {
                isHarmonyOS = true;
            }
        } catch (Throwable ignored) {
            // Not HarmonyOS
        }

        boolean isHuawei = isHarmonyOS
            || brand.toLowerCase().contains("huawei")
            || manufacturer.toLowerCase().contains("huawei")
            || brand.toLowerCase().contains("honor")
            || manufacturer.toLowerCase().contains("honor");

        JSObject ret = new JSObject();
        ret.put("brand", brand);
        ret.put("manufacturer", manufacturer);
        ret.put("isHarmonyOS", isHarmonyOS);
        ret.put("isHuawei", isHuawei);
        call.resolve(ret);
    }

    @PluginMethod
    public void ensureStoragePermission(PluginCall call) {
        // Android 10+ (API 29+) uses Scoped Storage (MediaStore) which requires no legacy storage permission
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            JSObject ret = new JSObject();
            ret.put("granted", true);
            call.resolve(ret);
            return;
        }
        if (getPermissionState("storage") == PermissionState.GRANTED) {
            JSObject ret = new JSObject();
            ret.put("granted", true);
            call.resolve(ret);
            return;
        }
        requestPermissionForAlias("storage", call, "storagePermsCallback");
    }

    @PermissionCallback
    private void storagePermsCallback(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("granted", getPermissionState("storage") == PermissionState.GRANTED);
        call.resolve(ret);
    }

    @PluginMethod
    public void openAppSettings(PluginCall call) {
        try {
            Intent intent = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS);
            Uri uri = Uri.fromParts("package", getContext().getPackageName(), null);
            intent.setData(uri);
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(intent);
            call.resolve();
        } catch (Exception e) {
            call.reject("Unable to open app settings: " + e.getMessage(), e);
        }
    }

    /**
     * Stream-write binary data in small chunks (e.g. 2MB) to app-private Cache directory.
     * App-private cache NEVER requires external storage permissions on any Android/HarmonyOS version.
     */
    @PluginMethod
    public void writeBinaryChunk(PluginCall call) {
        String filename = call.getString("filename");
        String base64 = call.getString("base64");
        boolean reset = Boolean.TRUE.equals(call.getBoolean("reset", false));

        if (filename == null || filename.isEmpty() || base64 == null) {
            call.reject("Missing filename or base64 data");
            return;
        }

        try {
            File dir = getContext().getCacheDir();
            if (!dir.exists()) {
                dir.mkdirs();
            }
            File outFile = new File(dir, filename);
            byte[] decoded = Base64.decode(base64, Base64.DEFAULT);
            try (FileOutputStream fos = new FileOutputStream(outFile, !reset)) {
                fos.write(decoded);
                fos.flush();
            }

            JSObject ret = new JSObject();
            ret.put("uri", Uri.fromFile(outFile).toString());
            call.resolve(ret);
        } catch (Exception e) {
            call.reject("Failed to write binary chunk: " + e.getMessage(), e);
        }
    }

    /**
     * Save a finished ZIP file from app Cache into public Downloads/LivePhotoStudio
     * via MediaStore.Downloads (Android 10+, zero permissions required) or legacy Downloads (Android 9-).
     */
    @PluginMethod
    public void saveZipToDownloads(PluginCall call) {
        String sourceUriStr = call.getString("uri");
        String filename = call.getString("filename", "LivePhoto.zip");

        if (sourceUriStr == null || sourceUriStr.isEmpty()) {
            call.reject("Missing source file uri");
            return;
        }

        try {
            File sourceFile = new File(Uri.parse(sourceUriStr).getPath());
            if (!sourceFile.exists()) {
                call.reject("Source cache file not found");
                return;
            }

            String savedPath;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                ContentResolver resolver = getContext().getContentResolver();
                ContentValues values = new ContentValues();
                values.put(MediaStore.Downloads.DISPLAY_NAME, filename);
                values.put(MediaStore.Downloads.MIME_TYPE, "application/zip");
                values.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/LivePhotoStudio");
                values.put(MediaStore.Downloads.IS_PENDING, 1);

                Uri targetUri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
                if (targetUri == null) {
                    call.reject("Failed to create MediaStore Downloads entry", "PERMISSION_DENIED");
                    return;
                }

                try (InputStream in = new FileInputStream(sourceFile);
                     OutputStream out = resolver.openOutputStream(targetUri)) {
                    if (out == null) {
                        call.reject("Failed to open Downloads output stream", "PERMISSION_DENIED");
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
                doneValues.put(MediaStore.Downloads.IS_PENDING, 0);
                resolver.update(targetUri, doneValues, null, null);
                savedPath = "Download/LivePhotoStudio/" + filename;
            } else {
                if (getPermissionState("storage") != PermissionState.GRANTED) {
                    call.reject("Storage permission required", "PERMISSION_DENIED");
                    return;
                }
                File dlDir = new File(
                    Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS),
                    "LivePhotoStudio"
                );
                if (!dlDir.exists()) {
                    dlDir.mkdirs();
                }
                File outFile = new File(dlDir, filename);
                try (InputStream in = new FileInputStream(sourceFile);
                     OutputStream out = new FileOutputStream(outFile)) {
                    byte[] buffer = new byte[65536];
                    int len;
                    while ((len = in.read(buffer)) != -1) {
                        out.write(buffer, 0, len);
                    }
                    out.flush();
                }
                savedPath = "Download/LivePhotoStudio/" + filename;
            }

            JSObject ret = new JSObject();
            ret.put("path", savedPath);
            call.resolve(ret);
        } catch (SecurityException se) {
            call.reject("Permission denied: " + se.getMessage(), "PERMISSION_DENIED", se);
        } catch (Exception e) {
            String msg = e.getMessage() != null ? e.getMessage() : "";
            if (msg.contains("EACCES") || msg.contains("Permission denied")) {
                call.reject("Permission denied: " + msg, "PERMISSION_DENIED", e);
            } else {
                call.reject("Failed to save ZIP: " + msg, e);
            }
        }
    }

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
                    call.reject("Failed to create MediaStore entry", "PERMISSION_DENIED");
                    return;
                }

                try (InputStream in = new FileInputStream(sourceFile);
                     OutputStream out = resolver.openOutputStream(targetUri)) {
                    if (out == null) {
                        call.reject("Failed to open MediaStore output stream", "PERMISSION_DENIED");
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
                if (getPermissionState("storage") != PermissionState.GRANTED) {
                    call.reject("Storage permission required", "PERMISSION_DENIED");
                    return;
                }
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
        } catch (SecurityException se) {
            call.reject("Permission denied: " + se.getMessage(), "PERMISSION_DENIED", se);
        } catch (Exception e) {
            String msg = e.getMessage() != null ? e.getMessage() : "";
            if (msg.contains("EACCES") || msg.contains("Permission denied")) {
                call.reject("Permission denied: " + msg, "PERMISSION_DENIED", e);
            } else {
                call.reject("Failed to save to gallery: " + msg, e);
            }
        }
    }
}
