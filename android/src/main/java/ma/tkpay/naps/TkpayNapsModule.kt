package ma.tkpay.naps

import com.facebook.react.bridge.*
import kotlinx.coroutines.*
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import java.io.InputStream
import java.io.OutputStream
import java.net.InetSocketAddress
import java.net.Socket

/**
 * React Native module for NAPS Pay TCP communication
 */
class TkpayNapsModule(reactContext: ReactApplicationContext) :
    ReactContextBaseJavaModule(reactContext) {

    private val scope = CoroutineScope(Dispatchers.IO + SupervisorJob())
    private var activeSocket: Socket? = null
    private var outputStream: OutputStream? = null
    private var inputStream: InputStream? = null
    private val usb by lazy { UsbSerial(reactApplicationContext) }
    private val usbLock = Mutex()

    override fun getName(): String = "TkpayNaps"

    override fun invalidate() {
        super.invalidate()
        scope.cancel()
        closeConnection()
        usb.close()
    }

    /** USB devices Android sees: deviceName, vendorId, productId (hex), manufacturer, cdc. */
    @ReactMethod
    fun usbListDevices(promise: Promise) {
        scope.launch {
            try {
                val list = Arguments.createArray()
                for (d in usb.list()) {
                    val m = Arguments.createMap()
                    m.putString("deviceName", d["deviceName"] as String)
                    m.putString("vendorId", d["vendorId"] as String)
                    m.putString("productId", d["productId"] as String)
                    (d["manufacturer"] as String?)?.let { m.putString("manufacturer", it) }
                    m.putBoolean("cdc", d["cdc"] as Boolean)
                    list.pushMap(m)
                }
                promise.resolve(list)
            } catch (e: Exception) {
                promise.reject(usbErrorCode(e), e.message, e)
            }
        }
    }

    /** Opens the USB serial port (asks the user for the USB permission the first time). */
    @ReactMethod
    fun usbOpen(deviceName: String, baudRate: Int, promise: Promise) {
        scope.launch {
            usbLock.withLock {
                try {
                    usb.open(deviceName, baudRate)
                    promise.resolve(null)
                } catch (e: Exception) {
                    usb.close()
                    promise.reject(usbErrorCode(e), e.message, e)
                }
            }
        }
    }

    /**
     * Writes [frame] (nothing if empty) and reads one reply on the open USB port. Same reply
     * rules as TCP (TlvFraming, 1 s silence, 64 KB cap, terminator stripped, card numbers
     * masked). [byteLengths] (Ingenico): the terminal counts lengths in UTF-8 bytes, so the reply
     * is read one character per byte and its lengths converted to characters. Otherwise (Sunmi)
     * it is read as UTF-8. On any error the port is closed, so a late reply is never read as the
     * answer to the next request.
     */
    @ReactMethod
    fun usbSendReceive(frame: String, timeout: Int, byteLengths: Boolean, promise: Promise) {
        scope.launch {
            usbLock.withLock {
                try {
                    if (!usb.isOpen()) throw IllegalStateException("USB port not open")
                    if (frame.isNotEmpty()) usb.write(frame.toByteArray(Charsets.UTF_8))
                    val charset = if (byteLengths) Charsets.ISO_8859_1 else Charsets.UTF_8
                    val bytes = usb.read(timeout, TlvFraming.MAX_RESPONSE_BYTES) {
                        TlvFraming.isReplyEnd(it, it.size, charset)
                    }
                    val complete = TlvFraming.isReplyEnd(bytes, bytes.size, charset)
                    var reply = String(bytes, charset)
                    // Strip the terminator of a complete reply; after a silence the last '?' may be the DP's own
                    if (complete) reply = reply.dropLast(1)
                    if (byteLengths) reply = TlvFraming.byteLengthsToCharLengths(reply)
                    promise.resolve(PanMasker.maskReply(reply))
                } catch (e: Exception) {
                    usb.close()
                    promise.reject(usbErrorCode(e), e.message, e)
                }
            }
        }
    }

    @ReactMethod
    fun usbClose(promise: Promise) {
        scope.launch {
            usbLock.withLock {
                usb.close()
                promise.resolve(null)
            }
        }
    }

    private fun usbErrorCode(e: Exception) = when (e) {
        is UsbTimeoutException -> "TIMEOUT"
        is SecurityException -> "USB_PERMISSION_DENIED"
        is InvalidResponseException -> "INVALID_RESPONSE"
        else -> "CONNECTION_ERROR"
    }

    /**
     * Send payment request to terminal
     * Opens a new connection and keeps it open for confirmation
     */
    @ReactMethod
    fun sendPaymentRequest(
        host: String,
        port: Int,
        tlvData: String,
        timeout: Int,
        promise: Promise
    ) {
        scope.launch {
            try {
                // Close any existing connection
                closeConnection()

                // Open new connection
                val socket = Socket()
                socket.soTimeout = timeout
                socket.connect(InetSocketAddress(host, port), timeout)

                activeSocket = socket
                outputStream = socket.getOutputStream()
                inputStream = socket.getInputStream()

                // Send data
                outputStream?.write(tlvData.toByteArray(Charsets.UTF_8))
                outputStream?.flush()

                // Receive response
                val response = receiveResponse(timeout)

                // Keep connection open for confirmation
                promise.resolve(PanMasker.maskReply(response))

            } catch (e: Exception) {
                closeConnection()
                promise.reject(errorCode(e), e.message, e)
            }
        }
    }

    /**
     * Send confirmation on existing connection
     * Must be called after sendPaymentRequest
     */
    @ReactMethod
    fun sendConfirmation(tlvData: String, timeout: Int, promise: Promise) {
        scope.launch {
            try {
                val socket = activeSocket
                if (socket == null || socket.isClosed) {
                    promise.reject("CONNECTION_ERROR", "No active connection")
                    return@launch
                }

                // Update timeout
                socket.soTimeout = timeout

                // Send data only if non-empty (empty = receive-only, e.g. waiting for MT=104)
                if (tlvData.isNotEmpty()) {
                    outputStream?.write(tlvData.toByteArray(Charsets.UTF_8))
                    outputStream?.flush()
                }

                // Receive response
                val response = receiveResponse(timeout)

                // Close connection after confirmation
                closeConnection()

                promise.resolve(PanMasker.maskReply(response))

            } catch (e: Exception) {
                closeConnection()
                promise.reject(errorCode(e), e.message, e)
            }
        }
    }

    /**
     * Test connection to terminal
     */
    @ReactMethod
    fun testConnection(host: String, port: Int, timeout: Int, promise: Promise) {
        scope.launch {
            try {
                val socket = Socket()
                socket.soTimeout = timeout
                socket.connect(InetSocketAddress(host, port), timeout)
                socket.close()
                promise.resolve(true)
            } catch (e: Exception) {
                promise.resolve(false)
            }
        }
    }

    /**
     * Receive a complete TLV response from the terminal.
     *
     * Terminal firmware variants differ:
     *   - Some append '!' as end-of-message terminator
     *   - Some append '?' as end-of-message terminator
     *   - Some send nothing and just stop writing
     *
     * Strategy: read with full timeout for the first byte, then drain with
     * a 1-second inter-chunk timeout. The reply is complete when walking its
     * TLV fields by length lands on '!' or '?' (TlvFraming); a terminator inside
     * a value (receipt lines end with '?') is data. Replies over 64 KB are
     * rejected. The terminator of a complete reply is stripped.
     */
    private fun receiveResponse(timeout: Int): String {
        val stream = inputStream ?: throw IllegalStateException("No active socket")
        val socket = activeSocket ?: throw IllegalStateException("No active socket")
        val raw = java.io.ByteArrayOutputStream()
        val buf = ByteArray(8192)

        // First read — full timeout (payment waits for customer to tap)
        socket.soTimeout = timeout
        val firstCount = stream.read(buf)
        if (firstCount == -1) throw IllegalStateException("Connection closed by terminal")
        raw.write(buf, 0, firstCount)

        // Drain until the reply is complete or 1-second silence
        socket.soTimeout = 1000
        var complete = TlvFraming.isReplyEnd(raw.toByteArray(), raw.size())
        while (!complete) {
            try {
                val n = stream.read(buf)
                if (n <= 0) break
                raw.write(buf, 0, n)
            } catch (e: java.net.SocketTimeoutException) {
                break
            }
            complete = TlvFraming.isReplyEnd(raw.toByteArray(), raw.size())
        }

        socket.soTimeout = timeout

        if (raw.size() == 0) throw IllegalStateException("Empty response from terminal")

        val response = String(raw.toByteArray(), Charsets.UTF_8)

        // Strip the terminator of a complete reply; after a silence the last '?' may be the DP's own
        return if (complete) response.dropLast(1) else response
    }

    private fun errorCode(e: Exception) =
        if (e is InvalidResponseException) "INVALID_RESPONSE" else "CONNECTION_ERROR"

    /**
     * Close active connection
     */
    private fun closeConnection() {
        try {
            outputStream?.close()
            inputStream?.close()
            activeSocket?.close()
        } catch (e: Exception) {
            // Ignore errors during close
        } finally {
            outputStream = null
            inputStream = null
            activeSocket = null
        }
    }
}
