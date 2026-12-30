import Foundation

enum HostInfoKind: String, Sendable {
    case quotaGuide = "quota-guide"
    case modelCapabilities = "model-capabilities"
    case forkGuide = "fork-guide"

    var path: String {
        switch self {
        case .quotaGuide: "/api/providers/quota-guide-page"
        case .modelCapabilities: "/api/providers/model-capabilities-page"
        case .forkGuide: "/api/providers/fork-guide-page"
        }
    }

    func allows(provider: String) -> Bool {
        switch self {
        case .quotaGuide: ["claude", "codex", "agy"].contains(provider)
        case .modelCapabilities: ["claude", "codex", "agy", "codebuddy", "pi"].contains(provider)
        case .forkGuide: ["codex", "claude", "pi"].contains(provider)
        }
    }
}

/// 主机提供的纯只读共享页（额度说明 / 模型能力详情）：严格无属性排版标签白名单，禁止链接、脚本、表单与外部资源。
struct HostInfoPage: Sendable {
    private struct Envelope: Decodable {
        let version: Int
        let html: String
    }

    static let limit = 64 * 1024
    let html: String

    static func endpoint(
        _ client: OwnwardClient,
        kind: HostInfoKind,
        provider: String? = nil,
        tier: String? = nil,
        language: UILang = .current
    ) -> URL? {
        guard !client.token.isEmpty,
              var url = URLComponents(string: client.base, encodingInvalidCharacters: false),
              url.scheme == "https", let host = url.host, !host.isEmpty,
              url.user == nil, url.password == nil, url.path.isEmpty, url.query == nil, url.fragment == nil,
              (1...65535).contains(url.port ?? 443) else { return nil }
        var query = "v=1&lang=\(language.rawValue)"
        if let provider, !provider.isEmpty {
            guard kind.allows(provider: provider) else { return nil }
            query += "&provider=\(provider)"
        }
        if let tier, !tier.isEmpty {
            guard kind == .forkGuide, tier == "priority" || tier == "default" else { return nil }
            query += "&tier=\(tier)"
        }
        url.path = kind.path
        url.query = query
        return url.url
    }

    static func load(_ client: OwnwardClient, kind: HostInfoKind, provider: String? = nil, tier: String? = nil) async throws -> Self {
        guard let url = endpoint(client, kind: kind, provider: provider, tier: tier) else { throw URLError(.badURL) }
        let (finalUrl, bytes, response) = try await client.hostPageBytes(url: url)
        guard let http = response as? HTTPURLResponse, http.statusCode == 200,
              http.url == finalUrl, http.mimeType == "application/json", http.expectedContentLength < limit else {
            throw URLError(.badServerResponse)
        }
        var body = Data()
        for try await byte in bytes {
            guard body.count < limit - 1 else { throw URLError(.dataLengthExceedsMaximum) }
            body.append(byte)
        }
        try Task.checkCancellation()
        return try Self(body)
    }

    init(_ data: Data) throws {
        let invalid = URLError(.cannotParseResponse)
        guard data.count < Self.limit else { throw invalid }
        let page = try JSONDecoder().decode(Envelope.self, from: data)
        guard page.version == 1, page.html.hasPrefix("<style>"),
              let end = page.html.range(of: "</style>", options: .literal) else { throw invalid }
        let css = String(page.html[..<end.lowerBound].dropFirst(7))
        guard !css.isEmpty,
              css.range(of: #"[<\\]|@import|url\s*\("#, options: [.regularExpression, .caseInsensitive]) == nil else {
            throw invalid
        }

        // 纯只读页面不允许任何属性、链接、脚本、表单或嵌套框架；按字节切分防止组合字符遮蔽 '<'。
        let tags: Set<String> = ["main", "h1", "h2", "p", "strong", "span", "small", "section"]
        var stack: [String] = []
        var seen = 0
        for part in page.html[end.upperBound...].utf8.split(separator: 60, omittingEmptySubsequences: false).dropFirst() {
            guard let close = part.firstIndex(of: 62) else { throw invalid }
            let tag = String(decoding: part[..<close], as: UTF8.self)
            if tag.hasPrefix("/") {
                guard stack.popLast() == String(tag.dropFirst()) else { throw invalid }
            } else if tags.contains(tag) {
                stack.append(tag)
                seen += 1
            } else {
                throw invalid
            }
            guard stack.count <= 16 else { throw invalid }
        }
        guard seen > 0, stack.isEmpty else { throw invalid }
        html = """
        <!doctype html><meta charset="utf-8">
        <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'">
        <meta name="viewport" content="width=device-width,initial-scale=1">
        \(page.html)
        """
    }
}
