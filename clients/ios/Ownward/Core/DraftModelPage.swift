import Foundation

/// 单一能力。只允许原生网络层取回片段，网页永远拿不到地址、令牌、Cookie 或原生通信桥。
struct DraftModelPage {
    private struct Envelope: Decodable {
        let version: Int
        let html: String
    }

    static let limit = 64 * 1024
    private static let pick = "https://model.invalid/pick/"
    let html: String
    private let options: Set<String>

    static func endpoint(_ client: OwnwardClient, language: UILang = .current) -> URL? {
        guard !client.token.isEmpty,
              var url = URLComponents(string: client.base, encodingInvalidCharacters: false),
              url.scheme == "https", let host = url.host, !host.isEmpty,
              url.user == nil, url.password == nil, url.path.isEmpty, url.query == nil, url.fragment == nil,
              (1...65535).contains(url.port ?? 443) else { return nil }
        url.path = "/api/providers/draft-model-page"
        url.query = "v=1&lang=\(language.rawValue)"
        return url.url
    }

    static func load(_ client: OwnwardClient, models: [String]) async throws -> Self {
        let (url, bytes, response) = try await client.draftPageBytes()
        guard let http = response as? HTTPURLResponse, http.statusCode == 200,
              http.url == url, http.mimeType == "application/json", http.expectedContentLength < limit else {
            throw URLError(.badServerResponse)
        }
        var body = Data()
        for try await byte in bytes {
            guard body.count < limit - 1 else { throw URLError(.dataLengthExceedsMaximum) }
            body.append(byte)
        }
        try Task.checkCancellation()
        return try Self(body, models: models)
    }

    init(_ data: Data, models: [String]) throws {
        let invalid = URLError(.cannotParseResponse)
        guard data.count < Self.limit else { throw invalid }
        let page = try JSONDecoder().decode(Envelope.self, from: data)
        guard page.version == 1, page.html.hasPrefix("<style>"),
              let end = page.html.range(of: "</style>", options: .literal) else { throw invalid }
        let css = String(page.html[..<end.lowerBound].dropFirst(7))
        guard !css.isEmpty, css.range(of: #"[<\\]|@import|url\s*\("#, options: [.regularExpression, .caseInsensitive]) == nil else { throw invalid }

        // 不接受其他属性、表单、文件选择器、资源加载或嵌入框架。按字节切分，不能让组合字符遮蔽 '<'。
        let tags: Set<String> = ["main", "h1", "p", "strong", "span", "small", "section"]
        let allowed = Set(models)
        var picks: Set<String> = []
        var stack: [String] = []
        for part in page.html[end.upperBound...].utf8.split(separator: 60, omittingEmptySubsequences: false).dropFirst() {
            guard let close = part.firstIndex(of: 62) else { throw invalid }
            let tag = String(decoding: part[..<close], as: UTF8.self)
            if tag.hasPrefix("/") {
                guard stack.popLast() == String(tag.dropFirst()) else { throw invalid }
            } else if tags.contains(tag) {
                stack.append(tag)
            } else {
                let prefix = "a href=\"\(Self.pick)"
                guard tag.hasPrefix(prefix), tag.hasSuffix("\""), !stack.contains("a") else { throw invalid }
                let slug = String(tag.dropFirst(prefix.count).dropLast())
                guard slug.wholeMatch(of: /[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}/) != nil,
                      allowed.contains(slug) else { throw invalid }
                picks.insert(slug)
                stack.append("a")
            }
            guard stack.count <= 16 else { throw invalid }
        }
        guard !picks.isEmpty, stack.isEmpty else { throw invalid }
        options = picks
        html = """
        <!doctype html><meta charset="utf-8">
        <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'">
        <meta name="viewport" content="width=device-width,initial-scale=1">
        \(page.html)
        """
    }

    func selection(_ url: URL) -> String? {
        let raw = url.absoluteString
        guard raw.hasPrefix(Self.pick) else { return nil }
        let slug = String(raw.dropFirst(Self.pick.count))
        return options.contains(slug) ? slug : nil
    }
}
