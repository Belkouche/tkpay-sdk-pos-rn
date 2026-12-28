package ma.tkpay.naps

/** Reply larger than [TlvFraming.MAX_RESPONSE_BYTES]; rejected as INVALID_RESPONSE. */
internal class InvalidResponseException(message: String) : Exception(message)

/**
 * TLV framing shared by the reply reader (TkpayNapsModule) and PanMasker.
 * Same rules as fieldEnd / isCompleteMessage in TlvProtocol.ts.
 */
internal object TlvFraming {
    /** Largest reply accepted (replies seen are ~2 KB). */
    const val MAX_RESPONSE_BYTES = 64 * 1024

    private fun isTerminator(c: Char) = c == '!' || c == '?'

    /** Value of [count] ASCII digits at [start], or -1 if out of range or any is not '0'..'9'. */
    private fun number(data: String, start: Int, count: Int): Int {
        if (start < 0 || start + count > data.length) return -1
        var value = 0
        for (k in start until start + count) {
            val c = data[k]
            if (c !in '0'..'9') return -1
            value = value * 10 + (c - '0')
        }
        return value
    }

    /**
     * End index (exclusive) of the field starting at [pos], or -1 if its header is not 3 + 3
     * ASCII digits. Can be past data.length when the field is not fully received yet. A DP (010)
     * declared 999 long ends at its own '?' end marker, found by walking its sub-records
     * (receipt sub-tag 030-039 + 3-digit length + value) and '*' line separators; the value
     * includes it. Any other sub-record ends the walk at the declared length.
     */
    fun fieldEnd(data: String, pos: Int): Int {
        val tag = number(data, pos, 3)
        val length = number(data, pos + 3, 3)
        if (tag < 0 || length < 0) return -1
        val declaredEnd = pos + 6 + length
        if (tag != 10 || length != 999) return declaredEnd
        var i = pos + 6
        while (i < data.length) {
            if (data[i] == '*') {
                i++
                continue
            }
            if (data[i] == '?') return maxOf(i + 1, declaredEnd)
            if (i + 6 > data.length) return data.length + 1 // rest of the receipt not received yet
            val subLength = number(data, i + 3, 3)
            // Only receipt sub-tags (030-039): anything else (e.g. a top-level 013 or 007 after
            // a DP that really is 999 long, with no '?') is not part of the DP.
            val subTag = number(data, i, 3)
            if (subTag !in 30..39 || subLength < 0) return declaredEnd
            i += 6 + subLength
        }
        return data.length + 1
    }

    /**
     * True once [buf] holds a complete reply: walking the fields by their length lands on a
     * '!' or '?'. A terminator inside a value (receipt lines end with '?') is data. If the data
     * is not TLV, a trailing terminator ends it.
     */
    fun isCompleteMessage(buf: String): Boolean {
        var pos = 0
        while (pos < buf.length) {
            if (isTerminator(buf[pos])) return true
            if (pos + 6 > buf.length) return false
            val end = fieldEnd(buf, pos)
            if (end < 0) return isTerminator(buf.last())
            pos = end
        }
        return false
    }

    /**
     * Reader check after each chunk: throws past [MAX_RESPONSE_BYTES], and walks the fields
     * only when the data ends with '!' or '?'.
     */
    fun isReplyEnd(bytes: ByteArray, count: Int, charset: java.nio.charset.Charset = Charsets.UTF_8): Boolean {
        if (count > MAX_RESPONSE_BYTES) {
            throw InvalidResponseException("Response larger than $MAX_RESPONSE_BYTES bytes")
        }
        if (count == 0) return false
        val last = bytes[count - 1]
        if (last != '!'.code.toByte() && last != '?'.code.toByte()) return false
        return isCompleteMessage(String(bytes, 0, count, charset))
    }

    /**
     * The Ingenico Lane3600 over USB counts field and DP sub-tag lengths in UTF-8 bytes (it sends
     * `ç` as a 3-byte replacement character), while the rest of the SDK counts characters, as the
     * Sunmi does. [latin1] holds one character per received byte. Each value, and each DP sub-tag
     * value, is decoded as UTF-8 and its length rewritten (DP still capped at 999, as the terminal
     * sends it). Port of byteLengthsToCharLengths in the Node SDK.
     */
    fun byteLengthsToCharLengths(latin1: String): String {
        val out = StringBuilder()
        var pos = 0
        while (pos < latin1.length && !isTerminator(latin1[pos])) {
            val end = fieldEnd(latin1, pos)
            if (end < 0 || end > latin1.length) break
            val tag = latin1.substring(pos, pos + 3)
            val raw = latin1.substring(pos + 6, end)
            val value = if (tag == "010") dpBytesToChars(raw) else fromBytes(raw)
            out.append(tag).append(lenField(value.length)).append(value)
            pos = end
        }
        return out.append(fromBytes(latin1.substring(pos))).toString()
    }

    private fun dpBytesToChars(dp: String): String {
        val out = StringBuilder()
        var i = 0
        while (i < dp.length) {
            if (dp[i] == '*' || dp[i] == '?') {
                out.append(dp[i++])
                continue
            }
            val length = number(dp, i + 3, 3)
            if (number(dp, i, 3) < 0 || length < 0 || i + 6 + length > dp.length) break
            val value = fromBytes(dp.substring(i + 6, i + 6 + length))
            out.append(dp, i, i + 3).append(lenField(value.length)).append(value)
            i += 6 + length
        }
        return out.append(fromBytes(dp.substring(i))).toString()
    }

    private fun fromBytes(latin1: String) = String(latin1.toByteArray(Charsets.ISO_8859_1), Charsets.UTF_8)

    private fun lenField(n: Int) = minOf(n, 999).toString().padStart(3, '0')
}
