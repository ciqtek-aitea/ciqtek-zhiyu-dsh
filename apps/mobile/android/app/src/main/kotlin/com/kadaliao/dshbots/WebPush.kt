package com.kadaliao.dshbots

import java.math.BigInteger
import java.security.AlgorithmParameters
import java.security.KeyFactory
import java.security.spec.ECGenParameterSpec
import java.security.spec.ECParameterSpec
import java.security.spec.ECPoint
import java.security.spec.ECPrivateKeySpec
import java.security.spec.ECPublicKeySpec
import javax.crypto.Cipher
import javax.crypto.KeyAgreement
import javax.crypto.Mac
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

/**
 * The phone's side of Web Push (RFC 8291, aes128gcm, one record): Bots encrypts each notification on the computer for
 * the key this phone gave it, so the relay and Google see only ciphertext. The same as ios/Shared/WebPush.swift.
 */
object WebPush {
    class Failure(message: String) : Exception(message)

    /** The keys for one relay endpoint: the computer, the P-256 private scalar and public point, the auth secret. */
    data class Keys(val computerId: String, val d: ByteArray, val publicKey: ByteArray, val auth: ByteArray)

    private val params: ECParameterSpec by lazy {
        AlgorithmParameters.getInstance("EC").apply { init(ECGenParameterSpec("secp256r1")) }.getParameterSpec(ECParameterSpec::class.java)
    }

    private fun hmac(key: ByteArray, data: ByteArray): ByteArray =
        Mac.getInstance("HmacSHA256").run {
            init(SecretKeySpec(key, "HmacSHA256"))
            doFinal(data)
        }

    /** HKDF-SHA256 for at most 32 bytes. */
    private fun hkdf(salt: ByteArray, ikm: ByteArray, info: ByteArray, length: Int): ByteArray =
        hmac(hmac(salt, ikm), info + byteArrayOf(1)).copyOf(length)

    fun decrypt(body: ByteArray, keys: Keys): ByteArray {
        if (body.size < 21 + 65 + 17 || body[20].toInt() != 65) throw Failure("not an aes128gcm message")
        val salt = body.copyOfRange(0, 16)
        val server = body.copyOfRange(21, 86)
        val sealed = body.copyOfRange(86, body.size)
        val factory = KeyFactory.getInstance("EC")
        val serverKey = try {
            factory.generatePublic(ECPublicKeySpec(ECPoint(BigInteger(1, server.copyOfRange(1, 33)), BigInteger(1, server.copyOfRange(33, 65))), params))
        } catch (e: Exception) {
            throw Failure("bad server key")
        }
        val shared = KeyAgreement.getInstance("ECDH").run {
            init(factory.generatePrivate(ECPrivateKeySpec(BigInteger(1, keys.d), params)))
            doPhase(serverKey, true)
            generateSecret()
        }
        val ikm = hkdf(keys.auth, shared, "WebPush: info".toByteArray() + byteArrayOf(0) + keys.publicKey + server, 32)
        val cek = hkdf(salt, ikm, "Content-Encoding: aes128gcm".toByteArray() + byteArrayOf(0), 16)
        val nonce = hkdf(salt, ikm, "Content-Encoding: nonce".toByteArray() + byteArrayOf(0), 12)
        val plain = try {
            Cipher.getInstance("AES/GCM/NoPadding").run {
                init(Cipher.DECRYPT_MODE, SecretKeySpec(cek, "AES"), GCMParameterSpec(128, nonce))
                doFinal(sealed)
            }
        } catch (e: Exception) {
            throw Failure("could not decrypt")
        }
        var end = plain.size - 1
        while (end >= 0 && plain[end].toInt() == 0) end--
        if (end < 0 || plain[end].toInt() != 2) throw Failure("no padding delimiter")
        return plain.copyOfRange(0, end)
    }
}
