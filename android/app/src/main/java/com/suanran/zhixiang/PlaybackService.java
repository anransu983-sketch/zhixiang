package com.suanran.zhixiang;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.ContentUris;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.net.Uri;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.media.AudioAttributes;
import android.media.AudioFocusRequest;
import android.media.AudioManager;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import android.util.Log;
import android.support.v4.media.MediaMetadataCompat;
import android.support.v4.media.session.MediaSessionCompat;
import android.support.v4.media.session.PlaybackStateCompat;
import android.util.Size;

import androidx.core.app.NotificationCompat;
import androidx.media.app.NotificationCompat.MediaStyle;
import androidx.media.session.MediaButtonReceiver;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.security.MessageDigest;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * 保活前台服务：播放开始时起，播放停止 / 队列播完时停。
 *
 * 0.1.52 起挂原生 MediaSession（WebView 不支持 Media Session Web API，
 * JS 侧 navigator.mediaSession 到不了三星系统播放卡，只能走原生）：
 * - 会话建在服务里，随服务生死；有曲目时 active + 媒体样式通知（上一首 /
 *   播放或暂停 / 下一首 + 封面），系统播放卡、锁屏、耳机线控都走它。
 * - 通知永远只有一个（NOTIFICATION_ID = 1）：有曲目时媒体样式，无曲目时
 *   回落到原来的纯文本通知，保活语义不变。
 * - 耳机与通知按钮不直接碰播放逻辑：会话回调只经 PlaybackPlugin 发
 *   mediaAction 事件，JS 侧按逻辑状态幂等处理（play 时已在播则不动）。
 * - 封面：本地传 albumId，原生 loadThumbnail 取 512px 缩略图（API 29+，
 *   以下跳过）；远程下载后压到 512px 内并落盘缓存，不走 data URL 往返。
 * - 曲目一换，旧封面加载任务凭世代号作废，不盖新曲的图。
 */
public class PlaybackService extends Service {

    public static final String ACTION_START = "com.suanran.zhixiang.ACTION_START_PLAYBACK";
    public static final String ACTION_STOP = "com.suanran.zhixiang.ACTION_STOP_PLAYBACK";
    public static final String ACTION_SET_MEDIA = "com.suanran.zhixiang.ACTION_SET_MEDIA";
    public static final String ACTION_SET_PLAYING = "com.suanran.zhixiang.ACTION_SET_PLAYING";
    public static final String ACTION_CLEAR_MEDIA = "com.suanran.zhixiang.ACTION_CLEAR_MEDIA";
    public static final String EXTRA_TITLE = "title";
    public static final String EXTRA_ARTIST = "artist";
    public static final String EXTRA_ALBUM = "album";
    public static final String EXTRA_COVER_URL = "coverUrl";
    public static final String EXTRA_ALBUM_ID = "albumId";
    public static final String EXTRA_PLAYING = "playing";

    private static final String CHANNEL_ID = "zhixiang_playback";
    private static final int NOTIFICATION_ID = 1;
    private static final int ARTWORK_MAX_PX = 512;
    private static final String TAG = "ZhixiangPlayback";
    private static final String SNAPSHOT_PREFS = "zhixiang_playback_snapshot";

    private AudioManager audioManager;
    private AudioFocusRequest focusRequest;
    private boolean focusHeld = false;
    private boolean foregroundRetryDone = false;
    private final AudioManager.OnAudioFocusChangeListener focusListener = focusChange -> {
        Log.i(TAG, "audioFocus change=" + focusChange);
        if (focusChange == AudioManager.AUDIOFOCUS_LOSS
                || focusChange == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT) {
            focusHeld = false;
            PlaybackPlugin.emitMediaAction("pause");
        }
    };

    private MediaSessionCompat session;
    private ExecutorService artworkExecutor;
    private Handler mainHandler;

    private String title = "";
    private String artist = "";
    private String album = "";
    private boolean hasMedia = false;
    private boolean playing = false;
    private Bitmap artwork;
    private int artworkGeneration = 0;

    @Override
    public void onCreate() {
        super.onCreate();
        audioManager = (AudioManager) getSystemService(Context.AUDIO_SERVICE);
        boolean notifPerm = Build.VERSION.SDK_INT < 33
                || checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS)
                        == PackageManager.PERMISSION_GRANTED;
        PowerManager power = (PowerManager) getSystemService(Context.POWER_SERVICE);
        boolean batteryIgnored = power != null
                && power.isIgnoringBatteryOptimizations(getPackageName());
        Log.i(TAG, "onCreate notifPerm=" + notifPerm + " batteryIgnored=" + batteryIgnored);
        mainHandler = new Handler(Looper.getMainLooper());
        artworkExecutor = Executors.newSingleThreadExecutor();
        session = new MediaSessionCompat(this, "Zhixiang");
        session.setFlags(MediaSessionCompat.FLAG_HANDLES_MEDIA_BUTTONS
                | MediaSessionCompat.FLAG_HANDLES_TRANSPORT_CONTROLS);
        session.setCallback(new MediaSessionCompat.Callback() {
            @Override
            public void onPlay() {
                PlaybackPlugin.emitMediaAction("play");
            }

            @Override
            public void onPause() {
                PlaybackPlugin.emitMediaAction("pause");
            }

            @Override
            public void onSkipToNext() {
                PlaybackPlugin.emitMediaAction("next");
            }

            @Override
            public void onSkipToPrevious() {
                PlaybackPlugin.emitMediaAction("previous");
            }

            @Override
            public void onStop() {
                // 没有 stop 语义：停当暂停处理，JS 侧按逻辑状态幂等。
                PlaybackPlugin.emitMediaAction("pause");
            }
        });
        Intent receiverIntent = new Intent(Intent.ACTION_MEDIA_BUTTON);
        receiverIntent.setClass(this, MediaButtonReceiver.class);
        int receiverFlags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            receiverFlags |= PendingIntent.FLAG_IMMUTABLE;
        }
        session.setMediaButtonReceiver(
                PendingIntent.getBroadcast(this, 0, receiverIntent, receiverFlags));
        session.setActive(false);
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent == null) {
            // 进程被杀后 sticky 重启：有播放快照就前台化为暂停态媒体卡，
            // 没有就停掉，不留无曲目的 zombie 服务空转（0.1.160）。
            SharedPreferences prefs = getSharedPreferences(SNAPSHOT_PREFS, MODE_PRIVATE);
            boolean snapHasMedia = prefs.getBoolean("hasMedia", false);
            boolean snapPlaying = prefs.getBoolean("playing", false);
            long snapAt = prefs.getLong("updatedAt", 0);
            long ageMs = System.currentTimeMillis() - snapAt;
            Log.i(TAG, "null-restart snapshotHasMedia=" + snapHasMedia
                    + " snapshotPlaying=" + snapPlaying + " ageMs=" + ageMs);
            if (snapHasMedia && snapPlaying && ageMs < 6L * 60 * 60 * 1000) {
                title = prefs.getString("title", "");
                artist = prefs.getString("artist", "");
                album = prefs.getString("album", "");
                hasMedia = true;
                playing = false;
                renderNotification();
                return START_STICKY;
            }
            stopSelf();
            return START_NOT_STICKY;
        }
        Log.i(TAG, "onStartCommand action=" + intent.getAction()
                + " flags=" + flags + " startId=" + startId
                + " hasMedia=" + hasMedia + " playing=" + playing);
        String action = intent.getAction();
        if (ACTION_STOP.equals(action)) {
            stopForegroundCompat();
            stopSelf();
            return START_NOT_STICKY;
        }
        if (Intent.ACTION_MEDIA_BUTTON.equals(action)) {
            // 清单里的 MediaButtonReceiver 查到本服务（MEDIA_BUTTON
            // intent-filter）后起服务并把按键 intent 转交过来；会话回调
            // 再经插件发给 JS，状态变化由 JS 同步回写。
            if (session != null) {
                MediaButtonReceiver.handleIntent(session, intent);
            }
            if (hasMedia) {
                renderNotification();
            } else {
                // 无曲目：按键无事可做，直接停，不留空通知；起前台
                // 服务的时限内 stopSelf 不触发超时异常。
                stopSelf();
            }
            return START_STICKY;
        }
        if (ACTION_SET_MEDIA.equals(action)) {
            title = stringExtra(intent, EXTRA_TITLE);
            artist = stringExtra(intent, EXTRA_ARTIST);
            album = stringExtra(intent, EXTRA_ALBUM);
            String coverUrl = stringExtra(intent, EXTRA_COVER_URL);
            long albumId = intent.getLongExtra(EXTRA_ALBUM_ID, -1);
            hasMedia = true;
            artwork = null;
            artworkGeneration++;
            renderNotification();
            loadArtworkAsync(artworkGeneration, albumId, coverUrl);
            return START_STICKY;
        }
        if (ACTION_SET_PLAYING.equals(action)) {
            playing = intent.getBooleanExtra(EXTRA_PLAYING, false);
            renderNotification();
            return START_STICKY;
        }
        if (ACTION_CLEAR_MEDIA.equals(action)) {
            // clear 即停：撤前台并停服务，不再渲染纯文本通知续命。
            hasMedia = false;
            playing = false;
            artwork = null;
            artworkGeneration++;
            saveSnapshot();
            abandonAudioFocus();
            if (session != null) {
                session.setActive(false);
                session.setPlaybackState(new PlaybackStateCompat.Builder()
                        .setActions(0)
                        .setState(PlaybackStateCompat.STATE_NONE,
                                PlaybackStateCompat.PLAYBACK_POSITION_UNKNOWN, 0f)
                        .build());
            }
            stopForegroundCompat();
            stopSelf();
            return START_NOT_STICKY;
        }
        // ACTION_START：JS 只在起播/恢复时发，置 hasMedia+playing 后
        // 首次渲染即媒体样式，会话先激活再进前台，不留无曲目窗口。
        title = stringExtra(intent, EXTRA_TITLE);
        artist = stringExtra(intent, EXTRA_ARTIST);
        hasMedia = true;
        playing = true;
        renderNotification();
        return START_STICKY;
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public void onTaskRemoved(Intent rootIntent) {
        Log.i(TAG, "onTaskRemoved hasMedia=" + hasMedia + " playing=" + playing);
        if (hasMedia && playing) {
            renderNotification();
        } else {
            stopSelf();
        }
        super.onTaskRemoved(rootIntent);
    }

    @Override
    public void onDestroy() {
        Log.i(TAG, "onDestroy hasMedia=" + hasMedia + " playing=" + playing);
        abandonAudioFocus();
        if (session != null) {
            session.setActive(false);
            session.release();
            session = null;
        }
        if (artworkExecutor != null) {
            artworkExecutor.shutdownNow();
            artworkExecutor = null;
        }
        stopForegroundCompat();
        super.onDestroy();
    }

    private void stopForegroundCompat() {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                stopForeground(Service.STOP_FOREGROUND_REMOVE);
            } else {
                stopForeground(true);
            }
        } catch (Exception e) {
            // 停止时异常不影响调用方。
        }
    }

    private String stringExtra(Intent intent, String key) {
        String value = intent.getStringExtra(key);
        return value == null ? "" : value;
    }

    private PendingIntent contentIntent() {
        Intent launch = new Intent(this, MainActivity.class);
        launch.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        int pendingFlags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            pendingFlags |= PendingIntent.FLAG_IMMUTABLE;
        }
        return PendingIntent.getActivity(this, 0, launch, pendingFlags);
    }

    /** 唯一通知入口：有曲目走媒体样式，无曲目走原来的纯文本样式。 */
    private void renderNotification() {
        createChannel();
        String songTitle = title.isEmpty() ? "芷湘" : title;
        String text = artist.isEmpty() ? "芷湘" : artist + " · 芷湘";
        Notification notification;
        if (hasMedia && session != null) {
            MediaMetadataCompat.Builder metadata = new MediaMetadataCompat.Builder()
                    .putString(MediaMetadataCompat.METADATA_KEY_TITLE, songTitle)
                    .putString(MediaMetadataCompat.METADATA_KEY_ARTIST, artist);
            if (!album.isEmpty()) {
                metadata.putString(MediaMetadataCompat.METADATA_KEY_ALBUM, album);
            }
            if (artwork != null) {
                metadata.putBitmap(MediaMetadataCompat.METADATA_KEY_ART, artwork);
            }
            session.setMetadata(metadata.build());
            session.setActive(true);
            int state = playing
                    ? PlaybackStateCompat.STATE_PLAYING
                    : PlaybackStateCompat.STATE_PAUSED;
            session.setPlaybackState(new PlaybackStateCompat.Builder()
                    .setActions(PlaybackStateCompat.ACTION_PLAY
                            | PlaybackStateCompat.ACTION_PAUSE
                            | PlaybackStateCompat.ACTION_PLAY_PAUSE
                            | PlaybackStateCompat.ACTION_SKIP_TO_NEXT
                            | PlaybackStateCompat.ACTION_SKIP_TO_PREVIOUS)
                    .setState(state, PlaybackStateCompat.PLAYBACK_POSITION_UNKNOWN,
                            playing ? 1.0f : 0f)
                    .build());
            int playPauseIcon = playing
                    ? android.R.drawable.ic_media_pause
                    : android.R.drawable.ic_media_play;
            NotificationCompat.Builder builder = new NotificationCompat.Builder(this, CHANNEL_ID)
                    .setSmallIcon(android.R.drawable.ic_media_play)
                    .setContentTitle(songTitle)
                    .setContentText(text)
                    .setContentIntent(contentIntent())
                    .setOngoing(true)
                    .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
                    .addAction(new NotificationCompat.Action(
                            android.R.drawable.ic_media_previous, "上一首",
                            MediaButtonReceiver.buildMediaButtonPendingIntent(
                                    this, PlaybackStateCompat.ACTION_SKIP_TO_PREVIOUS)))
                    .addAction(new NotificationCompat.Action(
                            playPauseIcon, "播放或暂停",
                            MediaButtonReceiver.buildMediaButtonPendingIntent(
                                    this, PlaybackStateCompat.ACTION_PLAY_PAUSE)))
                    .addAction(new NotificationCompat.Action(
                            android.R.drawable.ic_media_next, "下一首",
                            MediaButtonReceiver.buildMediaButtonPendingIntent(
                                    this, PlaybackStateCompat.ACTION_SKIP_TO_NEXT)))
                    .setStyle(new MediaStyle()
                            .setMediaSession(session.getSessionToken())
                            .setShowActionsInCompactView(0, 1, 2));
            if (artwork != null) {
                builder.setLargeIcon(artwork);
            }
            notification = builder.build();
        } else {
            if (session != null) {
                session.setActive(false);
                session.setPlaybackState(new PlaybackStateCompat.Builder()
                        .setActions(0)
                        .setState(PlaybackStateCompat.STATE_NONE,
                                PlaybackStateCompat.PLAYBACK_POSITION_UNKNOWN, 0f)
                        .build());
            }
            Notification.Builder builder;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                builder = new Notification.Builder(this, CHANNEL_ID);
            } else {
                builder = new Notification.Builder(this);
            }
            notification = builder
                    .setSmallIcon(android.R.drawable.ic_media_play)
                    .setContentTitle(songTitle)
                    .setContentText(text)
                    .setContentIntent(contentIntent())
                    .setOngoing(true)
                    .build();
        }
        saveSnapshot();
        if (playing) {
            requestAudioFocus();
        } else {
            abandonAudioFocus();
        }
        startForegroundLogged(notification);
    }

    private void startForegroundLogged(Notification notification) {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                startForeground(
                        NOTIFICATION_ID,
                        notification,
                        ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK);
            } else {
                startForeground(NOTIFICATION_ID, notification);
            }
            foregroundRetryDone = false;
            Log.i(TAG, "startForeground ok hasMedia=" + hasMedia + " playing=" + playing);
        } catch (Exception e) {
            // 保活失败必须留痕并重试一次：旧版空 catch 吞掉后播放裸奔，
            // 进程被回收时日志里什么都没有。
            Log.e(TAG, "startForeground fail err=" + e.getClass().getSimpleName()
                    + " " + e.getMessage());
            if (!foregroundRetryDone) {
                foregroundRetryDone = true;
                mainHandler.postDelayed(() -> renderNotification(), 500);
            }
        }
    }

    private void saveSnapshot() {
        getSharedPreferences(SNAPSHOT_PREFS, MODE_PRIVATE).edit()
                .putBoolean("hasMedia", hasMedia)
                .putBoolean("playing", playing)
                .putString("title", title)
                .putString("artist", artist)
                .putString("album", album)
                .putLong("updatedAt", System.currentTimeMillis())
                .apply();
    }

    private void requestAudioFocus() {
        if (audioManager == null || focusHeld) {
            return;
        }
        int result;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            if (focusRequest == null) {
                focusRequest = new AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN)
                        .setAudioAttributes(new AudioAttributes.Builder()
                                .setUsage(AudioAttributes.USAGE_MEDIA)
                                .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
                                .build())
                        .setOnAudioFocusChangeListener(focusListener)
                        .build();
            }
            result = audioManager.requestAudioFocus(focusRequest);
        } else {
            result = audioManager.requestAudioFocus(focusListener,
                    AudioManager.STREAM_MUSIC, AudioManager.AUDIOFOCUS_GAIN);
        }
        focusHeld = result == AudioManager.AUDIOFOCUS_REQUEST_GRANTED;
        Log.i(TAG, "audioFocus request granted=" + focusHeld);
    }

    private void abandonAudioFocus() {
        if (audioManager == null || !focusHeld) {
            return;
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && focusRequest != null) {
            audioManager.abandonAudioFocusRequest(focusRequest);
        } else {
            audioManager.abandonAudioFocus(focusListener);
        }
        focusHeld = false;
    }

    private void loadArtworkAsync(final int generation, final long albumId, final String coverUrl) {
        if (artworkExecutor == null) {
            return;
        }
        artworkExecutor.execute(new Runnable() {
            @Override
            public void run() {
                Bitmap bitmap = null;
                try {
                    if (albumId >= 0) {
                        bitmap = loadLocalArtwork(albumId);
                    } else if (coverUrl != null && coverUrl.startsWith("http")) {
                        bitmap = loadRemoteArtwork(coverUrl);
                    }
                } catch (Exception e) {
                    bitmap = null;
                }
                final Bitmap ready = bitmap;
                mainHandler.post(new Runnable() {
                    @Override
                    public void run() {
                        if (generation != artworkGeneration) {
                            return;
                        }
                        artwork = ready;
                        if (hasMedia) {
                            renderNotification();
                        }
                    }
                });
            }
        });
    }

    /** 本地封面：MediaStore albumart 缩略图，压到 512px 内；API 29 以下跳过。 */
    private Bitmap loadLocalArtwork(long albumId) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
            return null;
        }
        Uri uri = ContentUris.withAppendedId(
                Uri.parse("content://media/external/audio/albumart"), albumId);
        try {
            return getContentResolver().loadThumbnail(uri, new Size(ARTWORK_MAX_PX, ARTWORK_MAX_PX), null);
        } catch (Exception e) {
            return null;
        }
    }

    /** 远程封面：先读盘缓存， miss 再下载，统一压到 512px 内。 */
    private Bitmap loadRemoteArtwork(String coverUrl) {
        File dir = new File(getCacheDir(), "zhixiang-artwork");
        if (!dir.exists()) {
            dir.mkdirs();
        }
        File cached = new File(dir, md5Hex(coverUrl) + ".bin");
        byte[] bytes = null;
        if (cached.exists()) {
            bytes = readFile(cached);
        }
        if (bytes == null) {
            bytes = download(coverUrl);
            if (bytes != null) {
                writeFile(cached, bytes);
            }
        }
        if (bytes == null) {
            return null;
        }
        return decodeDownscaled(bytes);
    }

    private byte[] download(String coverUrl) {
        HttpURLConnection connection = null;
        try {
            connection = (HttpURLConnection) new URL(coverUrl).openConnection();
            connection.setConnectTimeout(5000);
            connection.setReadTimeout(8000);
            connection.setInstanceFollowRedirects(true);
            if (connection.getResponseCode() != HttpURLConnection.HTTP_OK) {
                return null;
            }
            InputStream input = connection.getInputStream();
            ByteArrayOutputStream output = new ByteArrayOutputStream();
            byte[] buffer = new byte[8192];
            int read;
            int total = 0;
            while ((read = input.read(buffer)) != -1) {
                total += read;
                if (total > 8 * 1024 * 1024) {
                    return null;
                }
                output.write(buffer, 0, read);
            }
            return output.toByteArray();
        } catch (Exception e) {
            return null;
        } finally {
            if (connection != null) {
                connection.disconnect();
            }
        }
    }

    private Bitmap decodeDownscaled(byte[] bytes) {
        BitmapFactory.Options bounds = new BitmapFactory.Options();
        bounds.inJustDecodeBounds = true;
        BitmapFactory.decodeByteArray(bytes, 0, bytes.length, bounds);
        if (bounds.outWidth <= 0 || bounds.outHeight <= 0) {
            return null;
        }
        int sample = 1;
        while (bounds.outWidth / sample > ARTWORK_MAX_PX
                || bounds.outHeight / sample > ARTWORK_MAX_PX) {
            sample *= 2;
        }
        BitmapFactory.Options options = new BitmapFactory.Options();
        options.inSampleSize = sample;
        return BitmapFactory.decodeByteArray(bytes, 0, bytes.length, options);
    }

    private byte[] readFile(File file) {
        try {
            FileInputStream input = new FileInputStream(file);
            ByteArrayOutputStream output = new ByteArrayOutputStream();
            byte[] buffer = new byte[8192];
            int read;
            while ((read = input.read(buffer)) != -1) {
                output.write(buffer, 0, read);
            }
            input.close();
            return output.toByteArray();
        } catch (Exception e) {
            return null;
        }
    }

    private void writeFile(File file, byte[] bytes) {
        try {
            FileOutputStream output = new FileOutputStream(file);
            output.write(bytes);
            output.close();
        } catch (Exception e) {
            // 缓存写失败不影响本次封面。
        }
    }

    private String md5Hex(String value) {
        try {
            MessageDigest digest = MessageDigest.getInstance("MD5");
            byte[] hash = digest.digest(value.getBytes("UTF-8"));
            StringBuilder hex = new StringBuilder();
            for (byte b : hash) {
                hex.append(String.format("%02x", b));
            }
            return hex.toString();
        } catch (Exception e) {
            return String.valueOf(value.hashCode());
        }
    }

    private void createChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
            return;
        }
        NotificationManager manager =
                (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (manager == null) {
            return;
        }
        if (manager.getNotificationChannel(CHANNEL_ID) != null) {
            return;
        }
        NotificationChannel channel = new NotificationChannel(
                CHANNEL_ID,
                "正在播放",
                NotificationManager.IMPORTANCE_LOW);
        channel.setDescription("显示当前正在播放的歌曲");
        manager.createNotificationChannel(channel);
    }
}
