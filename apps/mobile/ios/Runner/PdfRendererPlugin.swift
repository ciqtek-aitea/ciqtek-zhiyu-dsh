import Flutter
import PDFKit
import UIKit

/// Native zero-leak PDF page renderer using iOS built-in PDFKit / CoreGraphics (`dsh_bots/pdf_renderer`).
/// Renders pages strictly inside the app sandbox to in-memory PNG bytes with no system share/export surfaces.
final class PdfRendererPlugin: NSObject, FlutterPlugin {
  private let queue = DispatchQueue(label: "cn.com.ciqtek.dshbots.pdf_renderer", qos: .userInitiated)
  private var documents: [String: PDFDocument] = [:]

  static func register(with registrar: FlutterPluginRegistrar) {
    let plugin = PdfRendererPlugin()
    let channel = FlutterMethodChannel(name: "dsh_bots/pdf_renderer", binaryMessenger: registrar.messenger())
    registrar.addMethodCallDelegate(plugin, channel: channel)
  }

  func handle(_ call: FlutterMethodCall, result: @escaping FlutterResult) {
    let args = call.arguments as? [String: Any] ?? [:]
    switch call.method {
    case "open":
      guard let path = args["path"] as? String, !path.isEmpty else {
        result(FlutterError(code: "INVALID_ARGS", message: "path is required", details: nil))
        return
      }
      queue.async { [weak self] in
        guard let self else { return }
        let url = URL(fileURLWithPath: path)
        guard FileManager.default.fileExists(atPath: path),
              let doc = PDFDocument(url: url),
              doc.pageCount > 0 else {
          DispatchQueue.main.async {
            result(FlutterError(code: "OPEN_FAILED", message: "Unable to open PDF document", details: nil))
          }
          return
        }
        self.documents[path] = doc
        var pages: [[String: Double]] = []
        pages.reserveCapacity(doc.pageCount)
        for i in 0..<doc.pageCount {
          if let page = doc.page(at: i) {
            let bounds = page.bounds(for: .cropBox)
            let rot = ((page.rotation % 360) + 360) % 360
            let w = (rot == 90 || rot == 270) ? bounds.height : bounds.width
            let h = (rot == 90 || rot == 270) ? bounds.width : bounds.height
            pages.append(["width": Double(max(w, 1)), "height": Double(max(h, 1))])
          } else {
            pages.append(["width": 595.0, "height": 842.0])
          }
        }
        let payload: [String: Any] = [
          "pageCount": doc.pageCount,
          "pages": pages,
        ]
        DispatchQueue.main.async {
          result(payload)
        }
      }

    case "renderPage":
      guard let path = args["path"] as? String, !path.isEmpty,
            let pageIndex = args["pageIndex"] as? Int else {
        result(FlutterError(code: "INVALID_ARGS", message: "path and pageIndex are required", details: nil))
        return
      }
      let rawScale = (args["scale"] as? NSNumber)?.doubleValue ?? 2.0
      let scale = min(max(rawScale, 0.5), 4.0)

      queue.async { [weak self] in
        guard let self else { return }
        let doc: PDFDocument
        if let cached = self.documents[path] {
          doc = cached
        } else if let opened = PDFDocument(url: URL(fileURLWithPath: path)) {
          self.documents[path] = opened
          doc = opened
        } else {
          DispatchQueue.main.async {
            result(FlutterError(code: "NOT_OPEN", message: "PDF document is not open", details: nil))
          }
          return
        }

        guard pageIndex >= 0, pageIndex < doc.pageCount,
              let page = doc.page(at: pageIndex),
              let cgPage = page.pageRef else {
          DispatchQueue.main.async {
            result(FlutterError(code: "INVALID_PAGE", message: "Page index out of bounds", details: nil))
          }
          return
        }

        let bounds = page.bounds(for: .cropBox)
        let rot = ((page.rotation % 360) + 360) % 360
        let pageW = max((rot == 90 || rot == 270) ? bounds.height : bounds.width, 1)
        let pageH = max((rot == 90 || rot == 270) ? bounds.width : bounds.height, 1)

        var targetW = pageW * CGFloat(scale)
        var targetH = pageH * CGFloat(scale)
        let maxDim: CGFloat = 3200.0
        if max(targetW, targetH) > maxDim {
          let ratio = maxDim / max(targetW, targetH)
          targetW *= ratio
          targetH *= ratio
        }
        let widthPx = max(Int(targetW.rounded()), 1)
        let heightPx = max(Int(targetH.rounded()), 1)
        let renderRect = CGRect(x: 0, y: 0, width: widthPx, height: heightPx)

        let format = UIGraphicsImageRendererFormat()
        format.scale = 1.0
        format.opaque = true
        let renderer = UIGraphicsImageRenderer(size: renderRect.size, format: format)
        let image = renderer.image { ctx in
          let cg = ctx.cgContext
          cg.setFillColor(UIColor.white.cgColor)
          cg.fill(renderRect)
          cg.interpolationQuality = .high
          cg.setShouldAntialias(true)
          cg.setAllowsAntialiasing(true)
          cg.saveGState()
          cg.translateBy(x: 0, y: CGFloat(heightPx))
          cg.scaleBy(x: 1.0, y: -1.0)
          let transform = cgPage.getDrawingTransform(.cropBox, rect: renderRect, rotate: 0, preserveAspectRatio: true)
          cg.concatenate(transform)
          cg.drawPDFPage(cgPage)
          cg.restoreGState()
        }

        guard let pngData = image.pngData() else {
          DispatchQueue.main.async {
            result(FlutterError(code: "RENDER_FAILED", message: "Failed to encode rendered page as PNG", details: nil))
          }
          return
        }

        DispatchQueue.main.async {
          result(FlutterStandardTypedData(bytes: pngData))
        }
      }

    case "close":
      let path = args["path"] as? String ?? ""
      queue.async { [weak self] in
        guard let self else { return }
        if path.isEmpty {
          self.documents.removeAll()
        } else {
          self.documents.removeValue(forKey: path)
        }
        DispatchQueue.main.async {
          result(nil)
        }
      }

    default:
      result(FlutterMethodNotImplemented)
    }
  }
}
