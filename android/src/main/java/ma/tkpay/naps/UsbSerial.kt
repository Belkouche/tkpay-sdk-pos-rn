package ma.tkpay.naps

import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.hardware.usb.UsbConstants
import android.hardware.usb.UsbDevice
import android.hardware.usb.UsbDeviceConnection
import android.hardware.usb.UsbEndpoint
import android.hardware.usb.UsbInterface
import android.hardware.usb.UsbManager
import android.os.Build
import kotlinx.coroutines.suspendCancellableCoroutine
import java.io.ByteArrayOutputStream
import kotlin.coroutines.resume

internal class UsbTimeoutException(message: String) : Exception(message)

/**
 * A USB CDC-ACM serial port (Android USB host): the Ingenico Lane3600 and the Sunmi P2 both
 * enumerate as CDC-ACM devices. No third-party driver.
 */
internal class UsbSerial(private val context: Context) {
    private val manager = context.getSystemService(Context.USB_SERVICE) as UsbManager
    private var connection: UsbDeviceConnection? = null
    private var claimed: List<UsbInterface> = emptyList()
    private var inEp: UsbEndpoint? = null
    private var outEp: UsbEndpoint? = null

    /** The USB devices Android sees. */
    fun list(): List<Map<String, Any?>> = manager.deviceList.values.map { d ->
        mapOf(
            "deviceName" to d.deviceName,
            "vendorId" to "%04x".format(d.vendorId),
            "productId" to "%04x".format(d.productId),
            // May need the USB permission on some Android versions: then unknown.
            "manufacturer" to try { d.manufacturerName } catch (e: SecurityException) { null },
            "cdc" to (0 until d.interfaceCount).any {
                val c = d.getInterface(it).interfaceClass
                c == UsbConstants.USB_CLASS_COMM || c == UsbConstants.USB_CLASS_CDC_DATA
            },
        )
    }

    /** Opens [deviceName], asking the user for the USB permission first if needed. */
    suspend fun open(deviceName: String, baudRate: Int) {
        close()
        val device = manager.deviceList[deviceName]
            ?: throw IllegalStateException("USB device $deviceName not found (unplugged?)")
        if (!manager.hasPermission(device) && !requestPermission(device)) {
            throw SecurityException("USB permission denied for $deviceName")
        }
        val conn = manager.openDevice(device) ?: throw IllegalStateException("Cannot open USB device $deviceName")

        // Data interface: CDC data class with bulk IN + OUT, else any interface that has both.
        val data = (0 until device.interfaceCount).map { device.getInterface(it) }
            .sortedBy { if (it.interfaceClass == UsbConstants.USB_CLASS_CDC_DATA) 0 else 1 }
            .firstOrNull { bulk(it, UsbConstants.USB_DIR_IN) != null && bulk(it, UsbConstants.USB_DIR_OUT) != null }
        if (data == null) {
            conn.close()
            throw IllegalStateException("USB device $deviceName has no serial (bulk) interface")
        }
        val control = (0 until device.interfaceCount).map { device.getInterface(it) }
            .firstOrNull { it.interfaceClass == UsbConstants.USB_CLASS_COMM }

        val interfaces = listOfNotNull(control, data)
        for (i in interfaces) {
            if (!conn.claimInterface(i, true)) {
                conn.close()
                throw IllegalStateException("Cannot claim USB interface ${i.id} of $deviceName")
            }
        }
        connection = conn
        claimed = interfaces
        inEp = bulk(data, UsbConstants.USB_DIR_IN)
        outEp = bulk(data, UsbConstants.USB_DIR_OUT)

        if (control != null) {
            // SET_LINE_CODING: baud rate, 1 stop bit, no parity, 8 data bits.
            val coding = byteArrayOf(
                (baudRate and 0xff).toByte(), (baudRate shr 8 and 0xff).toByte(),
                (baudRate shr 16 and 0xff).toByte(), (baudRate shr 24 and 0xff).toByte(),
                0, 0, 8,
            )
            conn.controlTransfer(0x21, 0x20, 0, control.id, coding, coding.size, 1000)
            // SET_CONTROL_LINE_STATE: DTR and RTS asserted, as on the computer SDKs.
            conn.controlTransfer(0x21, 0x22, 0x03, control.id, null, 0, 1000)
        }
    }

    fun isOpen() = connection != null

    fun write(bytes: ByteArray) {
        val conn = connection ?: throw IllegalStateException("USB port not open")
        var offset = 0
        while (offset < bytes.size) {
            val chunk = bytes.copyOfRange(offset, minOf(bytes.size, offset + 16384))
            val n = conn.bulkTransfer(outEp, chunk, chunk.size, 5000)
            if (n <= 0) throw IllegalStateException("USB write failed")
            offset += n
        }
    }

    /**
     * Reads one reply: waits up to [timeoutMs] for the first bytes, then until [complete] says the
     * reply is whole or 1 s passes with no data. Throws past [maxBytes].
     */
    fun read(timeoutMs: Int, maxBytes: Int, complete: (ByteArray) -> Boolean): ByteArray {
        val conn = connection ?: throw IllegalStateException("USB port not open")
        val raw = ByteArrayOutputStream()
        val buf = ByteArray(16384)
        val deadline = System.currentTimeMillis() + timeoutMs
        var silenceEnd = Long.MAX_VALUE
        while (true) {
            val now = System.currentTimeMillis()
            val limit = if (raw.size() == 0) deadline else silenceEnd
            if (now >= limit) break
            val n = conn.bulkTransfer(inEp, buf, buf.size, minOf(200L, limit - now).toInt().coerceAtLeast(1))
            if (n <= 0) continue
            raw.write(buf, 0, n)
            if (raw.size() > maxBytes) throw InvalidResponseException("Response larger than $maxBytes bytes")
            if (complete(raw.toByteArray())) return raw.toByteArray()
            silenceEnd = System.currentTimeMillis() + 1000
        }
        if (raw.size() == 0) throw UsbTimeoutException("Read timed out")
        return raw.toByteArray()
    }

    fun close() {
        val conn = connection ?: return
        claimed.forEach { try { conn.releaseInterface(it) } catch (_: Exception) {} }
        conn.close()
        connection = null
        claimed = emptyList()
        inEp = null
        outEp = null
    }

    private fun bulk(i: UsbInterface, direction: Int): UsbEndpoint? =
        (0 until i.endpointCount).map { i.getEndpoint(it) }
            .firstOrNull { it.type == UsbConstants.USB_ENDPOINT_XFER_BULK && it.direction == direction }

    private suspend fun requestPermission(device: UsbDevice): Boolean =
        suspendCancellableCoroutine { cont ->
            val action = "${context.packageName}.TKPAY_USB_PERMISSION"
            val receiver = object : BroadcastReceiver() {
                override fun onReceive(c: Context, intent: Intent) {
                    if (intent.action != action) return
                    try { context.unregisterReceiver(this) } catch (_: Exception) {}
                    if (cont.isActive) cont.resume(intent.getBooleanExtra(UsbManager.EXTRA_PERMISSION_GRANTED, false))
                }
            }
            val filter = IntentFilter(action)
            if (Build.VERSION.SDK_INT >= 33) {
                context.registerReceiver(receiver, filter, Context.RECEIVER_NOT_EXPORTED)
            } else {
                @Suppress("UnspecifiedRegisterReceiverFlag")
                context.registerReceiver(receiver, filter)
            }
            cont.invokeOnCancellation { try { context.unregisterReceiver(receiver) } catch (_: Exception) {} }
            // Explicit intent (own package): required for a mutable PendingIntent on Android 14+.
            // Mutable so the system can add EXTRA_PERMISSION_GRANTED (Android 12+).
            val intent = Intent(action).setPackage(context.packageName)
            val flags = if (Build.VERSION.SDK_INT >= 31) PendingIntent.FLAG_MUTABLE else 0
            manager.requestPermission(device, PendingIntent.getBroadcast(context, 0, intent, flags))
        }
}
