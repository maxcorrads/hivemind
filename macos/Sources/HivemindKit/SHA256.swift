import CryptoKit
import Foundation

// SHA-256 for the remote hosts (docs/remote-hosts.md): the names of their SSH
// control sockets, the fingerprint of the runtime copied to them and the
// account identities compared across Macs. CryptoKit is an Apple system
// framework with no UI and no third-party code.

public enum SHA256Hash {
  public static func hash(_ data: some DataProtocol) -> Data {
    Data(CryptoKit.SHA256.hash(data: Data(data)))
  }

  /// Lowercase hex of `hash(data)`: 64 characters.
  public static func hex(_ data: some DataProtocol) -> String {
    Hex.encode(hash(data))
  }
}

/// Lowercase hex, the form every hash takes on the wire and on disk.
public enum Hex {
  public static func encode(_ bytes: some Sequence<UInt8>) -> String {
    let digits = Array("0123456789abcdef".utf8)
    var out = [UInt8]()
    for byte in bytes {
      out.append(digits[Int(byte >> 4)])
      out.append(digits[Int(byte & 0x0f)])
    }
    return String(decoding: out, as: UTF8.self)
  }
}
