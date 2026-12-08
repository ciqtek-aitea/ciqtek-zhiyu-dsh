import CryptoKit
import Foundation
import Security

/// Shared by the app and its Notification Service Extension: the keys this phone gave each computer for notifications,
/// kept in the Keychain group of the App Group (the extension reads them while the phone is locked), and the
/// decryption of what arrives (RFC 8291, aes128gcm). Bots encrypts each notification on the computer for these keys;
/// the relay, Apple and Google see only ciphertext.
enum WebPush {
    static let appGroup = "group.com.kadaliao.dshbots"
    static let service = "com.kadaliao.dshbots.push"

    enum Failure: Error, Equatable {
        case malformed
        case decryptFailed
        case noKeys
    }

    /// The keys for relay endpoint `id` (the `s` of a push): which computer, the P-256 private key and the auth secret.
    struct Keys: Codable {
        let computerId: String
        let d: Data
        let auth: Data
    }

    private static func query(_ extra: [CFString: Any] = [:]) -> CFDictionary {
        var q: [CFString: Any] = [kSecClass: kSecClassGenericPassword, kSecAttrService: service, kSecAttrAccessGroup: appGroup]
        for (k, v) in extra { q[k] = v }
        return q as CFDictionary
    }

    static func save(id: String, keys: Keys) throws {
        let data = try JSONEncoder().encode(keys)
        SecItemDelete(query([kSecAttrAccount: id]))
        let status = SecItemAdd(query([kSecAttrAccount: id, kSecValueData: data, kSecAttrAccessible: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly]), nil)
        guard status == errSecSuccess else { throw NSError(domain: NSOSStatusErrorDomain, code: Int(status)) }
    }

    static func keys(id: String) -> Keys? {
        var out: CFTypeRef?
        guard SecItemCopyMatching(query([kSecAttrAccount: id, kSecReturnData: true]), &out) == errSecSuccess, let data = out as? Data else { return nil }
        return try? JSONDecoder().decode(Keys.self, from: data)
    }

    static func delete(id: String) {
        SecItemDelete(query([kSecAttrAccount: id]))
    }

    /// The plaintext of an aes128gcm body of one record, its delimiter and padding taken off.
    static func decrypt(_ body: Data, keys: Keys) throws -> Data {
        let b = [UInt8](body)
        guard b.count >= 21 + 65 + 17, b[20] == 65 else { throw Failure.malformed }
        let salt = Data(b[0 ..< 16])
        let serverPublic = Data(b[21 ..< 86])
        let sealed = Data(b[86...])
        let privateKey: P256.KeyAgreement.PrivateKey
        let shared: SharedSecret
        do {
            privateKey = try P256.KeyAgreement.PrivateKey(rawRepresentation: keys.d)
            shared = try privateKey.sharedSecretFromKeyAgreement(with: P256.KeyAgreement.PublicKey(x963Representation: serverPublic))
        } catch {
            throw Failure.malformed
        }
        let info = Data("WebPush: info\u{0}".utf8) + privateKey.publicKey.x963Representation + serverPublic
        let ikm = shared.hkdfDerivedSymmetricKey(using: SHA256.self, salt: keys.auth, sharedInfo: info, outputByteCount: 32)
        let cek = HKDF<SHA256>.deriveKey(inputKeyMaterial: ikm, salt: salt, info: Data("Content-Encoding: aes128gcm\u{0}".utf8), outputByteCount: 16)
        let nonce = HKDF<SHA256>.deriveKey(inputKeyMaterial: ikm, salt: salt, info: Data("Content-Encoding: nonce\u{0}".utf8), outputByteCount: 12)
        let plain: Data
        do {
            let box = try AES.GCM.SealedBox(nonce: AES.GCM.Nonce(data: nonce.withUnsafeBytes { Data($0) }), ciphertext: sealed.dropLast(16), tag: sealed.suffix(16))
            plain = try AES.GCM.open(box, using: cek)
        } catch {
            throw Failure.decryptFailed
        }
        guard let end = plain.lastIndex(where: { $0 != 0 }), plain[end] == 2 else { throw Failure.malformed }
        return plain[plain.startIndex ..< end]
    }
}
