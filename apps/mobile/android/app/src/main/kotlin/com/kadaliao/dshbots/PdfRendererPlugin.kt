package com.kadaliao.dshbots

import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.pdf.PdfRenderer
import android.os.Handler
import android.os.Looper
import android.os.ParcelFileDescriptor
import io.flutter.plugin.common.BinaryMessenger
import io.flutter.plugin.common.MethodCall
import io.flutter.plugin.common.MethodChannel
import java.io.ByteArrayOutputStream
import java.io.File
import java.util.concurrent.Executors
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

/**
 * Native zero-leak PDF page renderer using Android API 26+ built-in [PdfRenderer] (`dsh_bots/pdf_renderer`).
 * Serialized on a dedicated single-thread executor to prevent concurrent page-open crashes.
 */
class PdfRendererPlugin(messenger: BinaryMessenger) : MethodChannel.MethodCallHandler {
    private data class OpenDoc(
        val fd: ParcelFileDescriptor,
        val renderer: PdfRenderer,
    )

    private val channel = MethodChannel(messenger, "dsh_bots/pdf_renderer")
    private val executor = Executors.newSingleThreadExecutor()
    private val mainHandler = Handler(Looper.getMainLooper())
    private val lock = Any()
    private val docs = HashMap<String, OpenDoc>()

    init {
        channel.setMethodCallHandler(this)
    }

    override fun onMethodCall(call: MethodCall, result: MethodChannel.Result) {
        when (call.method) {
            "open" -> {
                val path = call.argument<String>("path")
                if (path.isNullOrEmpty()) {
                    result.error("INVALID_ARGS", "path is required", null)
                    return
                }
                executor.execute {
                    try {
                        val payload = synchronized(lock) { openLocked(path) }
                        mainHandler.post { result.success(payload) }
                    } catch (e: Exception) {
                        mainHandler.post {
                            result.error("OPEN_FAILED", e.message ?: "Unable to open PDF", null)
                        }
                    }
                }
            }

            "renderPage" -> {
                val path = call.argument<String>("path")
                val pageIndex = call.argument<Int>("pageIndex")
                val rawScale = (call.argument<Number>("scale")?.toDouble()) ?: 2.0
                if (path.isNullOrEmpty() || pageIndex == null) {
                    result.error("INVALID_ARGS", "path and pageIndex are required", null)
                    return
                }
                val scale = min(max(rawScale, 0.5), 4.0)
                executor.execute {
                    try {
                        val pngBytes = synchronized(lock) { renderPageLocked(path, pageIndex, scale) }
                        mainHandler.post { result.success(pngBytes) }
                    } catch (e: Exception) {
                        mainHandler.post {
                            result.error("RENDER_FAILED", e.message ?: "Unable to render PDF page", null)
                        }
                    }
                }
            }

            "close" -> {
                val path = call.argument<String>("path") ?: ""
                executor.execute {
                    synchronized(lock) {
                        if (path.isEmpty()) {
                            closeAllLocked()
                        } else {
                            closeOneLocked(path)
                        }
                    }
                    mainHandler.post { result.success(null) }
                }
            }

            else -> result.notImplemented()
        }
    }

    private fun openLocked(path: String): Map<String, Any> {
        val file = File(path)
        if (!file.exists() || !file.isFile) {
            throw IllegalArgumentException("PDF file does not exist")
        }
        closeOneLocked(path)
        val fd = ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY)
        val renderer = try {
            PdfRenderer(fd)
        } catch (e: Exception) {
            try {
                fd.close()
            } catch (_: Exception) {
            }
            throw e
        }
        if (renderer.pageCount <= 0) {
            renderer.close()
            fd.close()
            throw IllegalStateException("PDF document has no pages")
        }
        docs[path] = OpenDoc(fd, renderer)
        val pages = ArrayList<Map<String, Double>>(renderer.pageCount)
        for (i in 0 until renderer.pageCount) {
            renderer.openPage(i).use { page ->
                pages.add(
                    mapOf(
                        "width" to max(page.width, 1).toDouble(),
                        "height" to max(page.height, 1).toDouble(),
                    )
                )
            }
        }
        return mapOf(
            "pageCount" to renderer.pageCount,
            "pages" to pages,
        )
    }

    private fun renderPageLocked(path: String, pageIndex: Int, scale: Double): ByteArray {
        val openDoc = docs[path] ?: run {
            openLocked(path)
            docs[path] ?: throw IllegalStateException("PDF document is not open")
        }
        val renderer = openDoc.renderer
        if (pageIndex < 0 || pageIndex >= renderer.pageCount) {
            throw IndexOutOfBoundsException("Page index out of bounds: $pageIndex")
        }
        renderer.openPage(pageIndex).use { page ->
            var targetW = max(page.width, 1) * scale
            var targetH = max(page.height, 1) * scale
            val maxDim = 3200.0
            if (max(targetW, targetH) > maxDim) {
                val ratio = maxDim / max(targetW, targetH)
                targetW *= ratio
                targetH *= ratio
            }
            val widthPx = max(targetW.roundToInt(), 1)
            val heightPx = max(targetH.roundToInt(), 1)
            val bitmap = Bitmap.createBitmap(widthPx, heightPx, Bitmap.Config.ARGB_8888)
            try {
                bitmap.eraseColor(Color.WHITE)
                page.render(bitmap, null, null, PdfRenderer.Page.RENDER_MODE_FOR_DISPLAY)
                val out = ByteArrayOutputStream()
                if (!bitmap.compress(Bitmap.CompressFormat.PNG, 100, out)) {
                    throw IllegalStateException("Failed to encode PNG")
                }
                return out.toByteArray()
            } finally {
                bitmap.recycle()
            }
        }
    }

    private fun closeOneLocked(path: String) {
        val doc = docs.remove(path) ?: return
        try {
            doc.renderer.close()
        } catch (_: Exception) {
        }
        try {
            doc.fd.close()
        } catch (_: Exception) {
        }
    }

    private fun closeAllLocked() {
        for (doc in docs.values) {
            try {
                doc.renderer.close()
            } catch (_: Exception) {
            }
            try {
                doc.fd.close()
            } catch (_: Exception) {
            }
        }
        docs.clear()
    }

    fun dispose() {
        channel.setMethodCallHandler(null)
        executor.execute {
            synchronized(lock) { closeAllLocked() }
        }
        executor.shutdown()
    }
}
