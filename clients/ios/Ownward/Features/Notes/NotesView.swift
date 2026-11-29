// V4「笔记库」（复用 /api/vault/list、/api/vault/search、/api/vault/file、/api/vault/save）：
// 支持收藏与最近访问、文件名即时过滤 + 全文搜索、Markdown 阅读及带 mtime 冲突保护的快速编辑保存。
import SwiftUI

struct NotesView: View {
    let client: OwnwardClient
    let openNote: (String) -> Void

    @State private var files: [VaultNoteFile] = []
    @State private var pinned: [String] = []
    @State private var recentPaths: [String] = []
    @State private var query = ""
    @State private var searchHits: [VaultSearchHit] = []
    @State private var searchingFullText = false
    @State private var error: String?
    @State private var loaded = false

    private var q: String { query.trimmingCharacters(in: .whitespacesAndNewlines) }

    var body: some View {
        let byPath = Dictionary(uniqueKeysWithValues: files.map { ($0.path, $0) })
        let pinnedFiles = pinned.compactMap { byPath[$0] }
        let recentFiles = recentPaths.filter { !pinned.contains($0) }.compactMap { byPath[$0] }.prefix(8)
        let nameFiltered = noteNameMatches(files, query: q)

        List {
            if let error {
                Text(error).font(.owBodyS).foregroundStyle(OW.danger).listRowBackground(Color.clear)
            }
            if q.isEmpty {
                if !pinnedFiles.isEmpty {
                    Section(tr("已收藏", "Pinned")) {
                        ForEach(pinnedFiles) { f in fileRow(f, isPinned: true) }
                    }
                }
                if !recentFiles.isEmpty {
                    Section(tr("最近打开", "Recent")) {
                        ForEach(Array(recentFiles)) { f in fileRow(f, isPinned: false) }
                    }
                }
                Section(tr("全部笔记 (\(String(files.count)))", "All notes (\(String(files.count)))")) {
                    ForEach(files.prefix(120)) { f in fileRow(f, isPinned: pinned.contains(f.path)) }
                }
            } else {
                if !nameFiltered.isEmpty {
                    Section(tr("文件名匹配 (\(String(nameFiltered.count)))", "Title matches (\(String(nameFiltered.count)))")) {
                        ForEach(nameFiltered.prefix(40)) { f in fileRow(f, isPinned: pinned.contains(f.path)) }
                    }
                }
                if q.count >= 2 {
                    Section(searchingFullText ? tr("正在全文搜索…", "Searching full text…") : tr("正文命中 (\(String(searchHits.count)))", "Content matches (\(String(searchHits.count)))")) {
                        ForEach(searchHits) { hit in
                            Button {
                                Haptics.tap()
                                openNote(hit.path)
                            } label: {
                                VStack(alignment: .leading, spacing: 3) {
                                    HStack {
                                        Text(hit.name).font(.owBodyM.weight(.medium)).foregroundStyle(OW.text).lineLimit(1)
                                        Spacer()
                                        if !hit.dir.isEmpty {
                                            Text(shortDir(hit.dir)).font(.owLabelS).foregroundStyle(OW.textDim).lineLimit(1)
                                        }
                                    }
                                    if let first = hit.matches.first {
                                        Text("L\(String(first.line)): \(first.text)")
                                            .font(.owLabelS).foregroundStyle(OW.textDim).lineLimit(2)
                                    }
                                }
                                .padding(.vertical, 2)
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }
                if nameFiltered.isEmpty && searchHits.isEmpty && !searchingFullText {
                    Text(tr("没有找到匹配「\(q)」的笔记", "No notes match “\(q)”"))
                        .caption().listRowBackground(Color.clear)
                }
            }
            if loaded && files.isEmpty && error == nil {
                Text(tr("Vault 中还没有 Markdown 笔记", "No Markdown notes in Vault yet"))
                    .caption().listRowBackground(Color.clear)
            }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .background(OW.bg)
        .navigationTitle(tr("笔记库", "Notes"))
        .navigationBarTitleDisplayMode(.inline)
        .toolbar(.hidden, for: .tabBar)
        .searchable(text: $query, prompt: tr("搜索笔记标题或正文", "Search note titles or content"))
        .refreshable { Haptics.tap(); await load() }
        .task { await load() }
        .task(id: q) {
            guard q.count >= 2 else { searchHits = []; searchingFullText = false; return }
            searchingFullText = true
            try? await Task.sleep(for: .milliseconds(240))
            guard !Task.isCancelled else { return }
            if let res = try? await client.vaultSearch(query: q), res.ok {
                searchHits = res.hits
            }
            searchingFullText = false
        }
    }

    private func fileRow(_ f: VaultNoteFile, isPinned: Bool) -> some View {
        Button {
            Haptics.tap()
            openNote(f.path)
        } label: {
            HStack(spacing: 10) {
                Image(systemName: isPinned ? "pin.fill" : "doc.text")
                    .font(.system(size: 14))
                    .foregroundStyle(isPinned ? OW.accent : OW.textDim)
                    .frame(width: 20)
                VStack(alignment: .leading, spacing: 2) {
                    Text(f.name).font(.owBodyM).foregroundStyle(OW.text).lineLimit(1)
                    HStack(spacing: 6) {
                        if !f.dir.isEmpty { Text(shortDir(f.dir)) }
                        if f.mtime > 0 { Text(TimeFormat.ago(epochMs: f.mtime)) }
                    }
                    .font(.owLabelS).foregroundStyle(OW.textDim).lineLimit(1)
                }
                Spacer()
            }
            .padding(.vertical, 2)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private func shortDir(_ dir: String) -> String {
        dir.split(separator: "/").suffix(2).joined(separator: "/")
    }

    private func load() async {
        async let p = try? client.vaultPrefs()
        do {
            files = try await client.vaultList()
            error = nil
        } catch {
            self.error = error.userMessage
        }
        if let prefs = await p, prefs.ok {
            pinned = prefs.pinned
            recentPaths = prefs.recent.map(\.path)
        }
        loaded = true
    }
}

struct NoteDetailView: View {
    let client: OwnwardClient
    let path: String

    @State private var rawText = ""
    @State private var draftText = ""
    @State private var baseMtime: Int64 = 0
    @State private var isPinned = false
    @State private var editing = false
    @State private var saving = false
    @State private var loading = true
    @State private var error: String?
    @State private var notice: String?

    private var title: String {
        let last = path.split(separator: "/").last.map(String.init) ?? path
        return last.hasSuffix(".md") ? String(last.dropLast(3)) : last
    }

    var body: some View {
        Group {
            if loading {
                VStack { Spacer(); ProgressView(); Spacer() }
            } else if let error {
                VStack(spacing: 12) {
                    Text(error).font(.owBodyS).foregroundStyle(OW.danger)
                    Button(tr("重试", "Retry")) { Task { await load() } }.buttonStyle(.bordered)
                }
                .padding(24)
            } else if editing {
                TextEditor(text: $draftText)
                    .font(.system(size: 14, design: .monospaced))
                    .scrollContentBackground(.hidden)
                    .padding(.horizontal, 12)
            } else {
                let parsed = stripNoteFrontmatter(rawText)
                ScrollView {
                    VStack(alignment: .leading, spacing: 12) {
                        if !parsed.props.isEmpty {
                            ScrollView(.horizontal, showsIndicators: false) {
                                HStack(spacing: 6) {
                                    ForEach(Array(parsed.props.enumerated()), id: \.offset) { _, kv in
                                        Text("\(kv.0): \(kv.1)")
                                            .font(.owLabelS).foregroundStyle(OW.textDim)
                                            .padding(.horizontal, 8).padding(.vertical, 4)
                                            .background(OW.surface1, in: Capsule())
                                    }
                                }
                            }
                        }
                        MarkdownText(text: parsed.body).textSelection(.enabled)
                    }
                    .padding(16)
                }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(OW.bg)
        .navigationTitle(title)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar(.hidden, for: .tabBar)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button {
                    Task { await togglePin() }
                } label: {
                    Image(systemName: isPinned ? "pin.slash" : "pin")
                }
                .accessibilityLabel(isPinned ? tr("取消收藏", "Unpin") : tr("收藏", "Pin"))
            }
            if !loading && error == nil {
                ToolbarItem(placement: .topBarTrailing) {
                    if editing {
                        Button(saving ? tr("保存中…", "Saving…") : tr("保存", "Save")) {
                            Task { await save() }
                        }
                        .disabled(saving || draftText == rawText)
                    } else {
                        Button(tr("编辑", "Edit")) {
                            draftText = rawText
                            editing = true
                        }
                    }
                }
            }
        }
        .toast($notice)
        .task(id: path) { await load() }
    }

    private func load() async {
        loading = true
        defer { loading = false }
        async let prefs = try? client.vaultPrefs()
        do {
            let r = try await client.vaultFile(path: path)
            if !r.ok {
                error = r.msg.isEmpty ? tr("笔记读取失败", "Failed to read note") : r.msg
            } else {
                rawText = r.text
                draftText = r.text
                baseMtime = r.mtime
                error = nil
            }
        } catch {
            self.error = error.userMessage
        }
        if let p = await prefs, p.ok {
            isPinned = p.pinned.contains(path)
        }
    }

    private func togglePin() async {
        let target = !isPinned
        if let r = try? await client.vaultTogglePin(path: path, pin: target), r.ok {
            isPinned = r.pinned.contains(path)
            Haptics.selection()
            notice = isPinned ? tr("已收藏", "Pinned") : tr("已取消收藏", "Unpinned")
        }
    }

    private func save() async {
        guard !saving else { return }
        saving = true
        defer { saving = false }
        do {
            let r = try await client.vaultSave(path: path, text: draftText, baseMtime: baseMtime)
            if !r.ok {
                Haptics.error()
                notice = r.code == "VAULT_CONFLICT"
                    ? tr("磁盘上的笔记已被修改，为防覆盖已停止保存，请返回重进核对。", "Note changed on disk; save aborted to prevent overwrite.")
                    : (r.msg.isEmpty ? tr("保存失败", "Save failed") : r.msg)
                return
            }
            rawText = draftText
            baseMtime = r.mtime
            editing = false
            Haptics.success()
            notice = tr("已保存", "Saved")
        } catch {
            Haptics.error()
            notice = error.userMessage
        }
    }
}
