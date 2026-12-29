// V4「资料库」（Vault 笔记库 + HTML 分享管理 + 私人文件）：
// - 笔记：收藏与最近访问、文件名即时过滤 + 全文搜索、Markdown 阅读及带 mtime 冲突保护的快速编辑保存；
// - 分享：按可见性 / 过期筛选、复制链接与打包文案、原地改标题 / 权限 / 访问码 / 有效期、历史版本回滚、同源重复清理、删除与回跳来源会话。
import QuickLook
import SwiftUI
import UIKit

enum LibraryTab: String, CaseIterable, Codable, Sendable {
    case notes, shares, files

    static let storageKey = "ownward.library.tabs.v1"

    static func normalize(_ raw: [String]) -> [LibraryTab] {
        var out: [LibraryTab] = []
        for s in raw {
            if let item = LibraryTab(rawValue: s), !out.contains(item) {
                out.append(item)
            }
        }
        for item in Self.allCases where !out.contains(item) {
            out.append(item)
        }
        return out
    }

    static func move(_ order: [LibraryTab], tab: LibraryTab, delta: Int) -> [LibraryTab] {
        var cur = normalize(order.map(\.rawValue))
        guard let from = cur.firstIndex(of: tab) else { return cur }
        let target = max(0, min(cur.count - 1, from + delta))
        guard from != target else { return cur }
        cur.remove(at: from)
        cur.insert(tab, at: target)
        return cur
    }

    static func loadCached(_ defaults: UserDefaults = .standard) -> [LibraryTab] {
        normalize(defaults.stringArray(forKey: storageKey) ?? [])
    }

    static func saveCached(_ order: [LibraryTab], _ defaults: UserDefaults = .standard) {
        defaults.set(normalize(order.map(\.rawValue)).map(\.rawValue), forKey: storageKey)
    }

    var shortTitle: String {
        switch self {
        case .notes: tr("笔记", "Notes")
        case .shares: tr("分享", "Shares")
        case .files: tr("文件", "Files")
        }
    }
}

struct NotesView: View {
    let client: OwnwardClient
    let openNote: (String) -> Void
    var openRoute: (Route) -> Void = { _ in }

    @State private var tabOrder: [LibraryTab] = LibraryTab.loadCached()
    @State private var tab: LibraryTab = LibraryTab.loadCached().first ?? .notes
    @State private var userPickedTab = false
    @State private var showingOrderSheet = false
    @State private var transfers = LibraryTransfers()
    @State private var files: [VaultNoteFile] = []
    @State private var pinned: [String] = []
    @State private var recentPaths: [String] = []
    @State private var query = ""
    @State private var fileQuery = ""
    @State private var searchHits: [VaultSearchHit] = []
    @State private var searchingFullText = false
    @State private var error: String?
    @State private var loaded = false

    @State private var shares: [ShareAdminItem] = []
    @State private var shareSelection: ShareSelection?
    @State private var showingArchived = false
    @State private var deleting: [ShareAdminItem]?
    @State private var organizing = false
    @State private var sharesRequest = 0
    @State private var shareVisFilter: ShareVisibilityFilter = .all
    @State private var hideExpiredShares = false
    @State private var sharesError: String?
    @State private var sharesLoaded = false
    @State private var selectedShare: ShareAdminItem?
    @State private var pendingCleanGroup: ShareDuplicateGroup?
    @State private var cleaningDuplicates = false
    @State private var toast: String?

    private var q: String { query.trimmingCharacters(in: .whitespacesAndNewlines) }

    private var visibleShares: [ShareAdminItem] {
        filterShares(shares, query: q, visibility: shareVisFilter, hideExpired: hideExpiredShares, archived: showingArchived)
    }

    var body: some View {
        let byPath = Dictionary(uniqueKeysWithValues: files.map { ($0.path, $0) })
        let pinnedFiles = pinned.compactMap { byPath[$0] }
        let recentFiles = recentPaths.filter { !pinned.contains($0) }.compactMap { byPath[$0] }.prefix(8)
        let nameFiltered = noteNameMatches(files, query: q)
        let filteredShares = visibleShares
        let shareQueryHits = q.isEmpty ? 0 : filterShares(shares, query: q, visibility: .all, hideExpired: false).count
        let noteQueryHits = q.isEmpty ? 0 : max(nameFiltered.count, searchHits.count)
        let dupGroups = findDuplicateShareGroups(filteredShares)

        List {
            Section {
                Picker("", selection: Binding(get: { tab }, set: { userPickedTab = true; tab = $0 })) {
                    ForEach(tabOrder, id: \.self) { item in
                        switch item {
                        case .notes:
                            Text(tr("笔记 (\(String(files.count)))", "Notes (\(String(files.count)))")).tag(LibraryTab.notes)
                        case .shares:
                            Text(tr("分享 (\(String(shares.count)))", "Shares (\(String(shares.count)))")).tag(LibraryTab.shares)
                        case .files:
                            Text(tr("文件", "Files")).tag(LibraryTab.files)
                        }
                    }
                }
                .pickerStyle(.segmented)
                .listRowInsets(EdgeInsets(top: 6, leading: 16, bottom: 6, trailing: 16))
                .listRowBackground(Color.clear)
            }

            if !q.isEmpty {
                if tab == .notes && shareQueryHits > 0 {
                    Section {
                        Button {
                            Haptics.selection()
                            userPickedTab = true
                            showingArchived = false
                            shareVisFilter = .all
                            hideExpiredShares = false
                            tab = .shares
                        } label: {
                            HStack {
                                Image(systemName: "link").foregroundStyle(OW.accent)
                                Text(tr("分享命中 \(String(shareQueryHits)) 项 →", "\(String(shareQueryHits)) share matches →"))
                                    .font(.owLabelM).foregroundStyle(OW.accent)
                                Spacer()
                            }
                        }
                        .buttonStyle(.plain)
                    }
                } else if tab == .shares && noteQueryHits > 0 {
                    Section {
                        Button {
                            Haptics.selection()
                            userPickedTab = true
                            tab = .notes
                        } label: {
                            HStack {
                                Image(systemName: "doc.text").foregroundStyle(OW.accent)
                                Text(tr("笔记命中 \(String(noteQueryHits)) 项 →", "\(String(noteQueryHits)) note matches →"))
                                    .font(.owLabelM).foregroundStyle(OW.accent)
                                Spacer()
                            }
                        }
                        .buttonStyle(.plain)
                    }
                }
            }

            if tab == .notes {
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
            } else if tab == .files {
                LibraryFileSections(client: client, model: transfers, query: fileQuery.trimmingCharacters(in: .whitespacesAndNewlines))
            } else {
                sharesTabSections(filteredShares: filteredShares, dupGroups: dupGroups)
            }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .background(OW.bg)
        .navigationTitle(tr("资料库", "Library"))
        .navigationBarTitleDisplayMode(.inline)
        .toolbar(.hidden, for: .tabBar)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button {
                    Haptics.tap()
                    showingOrderSheet = true
                } label: {
                    Image(systemName: "arrow.left.arrow.right")
                }
                .accessibilityLabel(tr("自定义页签顺序", "Customize tab order"))
            }
        }
        .sheet(isPresented: $showingOrderSheet) {
            NavigationStack {
                List {
                    Section {
                        ForEach(Array(tabOrder.enumerated()), id: \.element) { idx, item in
                            HStack(spacing: 12) {
                                Text("\(String(idx + 1))")
                                    .font(.owLabelS.monospacedDigit())
                                    .foregroundStyle(OW.textDim)
                                    .frame(width: 16)
                                Text(item.shortTitle)
                                    .font(.owBodyM.weight(.medium))
                                    .foregroundStyle(OW.text)
                                if idx == 0 {
                                    Text(tr("默认", "Default"))
                                        .font(.owLabelS)
                                        .foregroundStyle(OW.textDim)
                                        .padding(.horizontal, 6)
                                        .padding(.vertical, 2)
                                        .background(OW.surface1, in: Capsule())
                                }
                                Spacer()
                                Button {
                                    applyTabOrder(LibraryTab.move(tabOrder, tab: item, delta: -1))
                                } label: {
                                    Image(systemName: "arrow.up")
                                }
                                .buttonStyle(.borderless)
                                .disabled(idx == 0)
                                .accessibilityLabel(tr("前移", "Move earlier"))

                                Button {
                                    applyTabOrder(LibraryTab.move(tabOrder, tab: item, delta: 1))
                                } label: {
                                    Image(systemName: "arrow.down")
                                }
                                .buttonStyle(.borderless)
                                .disabled(idx == tabOrder.count - 1)
                                .accessibilityLabel(tr("后移", "Move later"))
                            }
                        }
                    } footer: {
                        Text(tr("排在首位的页签作为默认打开页，顺序在电脑与手机间同步。", "The first tab opens by default and syncs across desktop and mobile."))
                    }
                }
                .navigationTitle(tr("页签顺序", "Tab Order"))
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    if tabOrder != LibraryTab.allCases {
                        ToolbarItem(placement: .topBarLeading) {
                            Button(tr("恢复默认", "Reset")) {
                                applyTabOrder(LibraryTab.allCases)
                            }
                        }
                    }
                    ToolbarItem(placement: .topBarTrailing) {
                        Button(tr("完成", "Done")) { showingOrderSheet = false }
                    }
                }
            }
            .presentationDetents([.height(310), .medium])
        }
        .searchable(
            text: tab == .files ? $fileQuery : $query,
            prompt: tab == .files ? tr("搜索文件名", "Search filenames") : tab == .notes
                ? tr("搜索笔记标题、正文或分享", "Search notes or shares")
                : tr("搜索分享标题、来源或笔记", "Search shares, source or notes")
        )
        .toast($toast)
        .onChange(of: tab) { shareSelection = nil }
        .onChange(of: q) { shareSelection = nil }
        .onChange(of: shareVisFilter) { shareSelection = nil }
        .onChange(of: hideExpiredShares) { shareSelection = nil }
        .safeAreaInset(edge: .bottom) {
            if tab == .shares, let selection = shareSelection {
                shareActions(selection.chosen(in: filteredShares), visible: filteredShares)
            }
        }
        .confirmationDialog(
            tr("永久删除 \(String(deleting?.count ?? 0)) 份分享？", "Permanently delete \(String(deleting?.count ?? 0)) shares?"),
            isPresented: Binding(get: { deleting != nil }, set: { if !$0 { deleting = nil } }),
            titleVisibility: .visible, presenting: deleting
        ) { items in
            Button(tr("删除", "Delete"), role: .destructive) { Task { await organize(.delete, items) } }
            Button(tr("取消", "Cancel"), role: .cancel) {}
        } message: { items in
            Text(items.prefix(3).map(\.title).joined(separator: "\n") + "\n" +
                 tr("原链接和历史版本都将失效，无法恢复。", "Links and prior versions will stop working. This cannot be undone."))
        }
        .task(id: tab) {
            if tab == .files { await transfers.refresh(client) }
        }
        .sheet(item: $transfers.exporting) { SaveOriginal(copy: $0) }
        .quickLookPreview(Binding(get: { transfers.preview?.url }, set: { if $0 == nil { transfers.preview = nil } }))
        .sheet(item: $selectedShare) { share in
            ShareDetailSheet(
                client: client,
                share: share,
                openRoute: { route in
                    selectedShare = nil
                    openRoute(route)
                },
                onUpdated: { updated in
                    sharesRequest += 1
                    if let idx = shares.firstIndex(where: { $0.id == updated.id }) {
                        shares[idx] = updated
                    }
                    selectedShare = updated
                },
                onDeleted: { deletedId, cleanupFailed in
                    sharesRequest += 1
                    shares.removeAll { $0.id == deletedId }
                    selectedShare = nil
                    toast = cleanupFailed
                        ? tr("链接已删除，部分文件清理失败", "Links deleted. Some files could not be removed.")
                        : tr("已删除分享", "Share deleted")
                }
            )
        }
        .confirmationDialog(
            tr("清理同源旧版分享？", "Clean older duplicate shares?"),
            isPresented: Binding(get: { pendingCleanGroup != nil }, set: { if !$0 { pendingCleanGroup = nil } }),
            titleVisibility: .visible
        ) {
            if let g = pendingCleanGroup {
                Button(
                    tr("保留最新，删除其余 \(String(g.older.count)) 个（释放 \(formatShareBytes(g.olderBytes))）",
                       "Keep latest & delete \(String(g.older.count)) older (\(formatShareBytes(g.olderBytes)))"),
                    role: .destructive
                ) {
                    Task { await cleanDuplicateGroup(g) }
                }
            }
            Button(tr("取消", "Cancel"), role: .cancel) { pendingCleanGroup = nil }
        } message: {
            if let g = pendingCleanGroup {
                Text(tr("将保留「\(g.latest.title)」，删除同源的 \(String(g.older.count)) 个旧分享链接。",
                        "Keeps “\(g.latest.title)” and deletes \(String(g.older.count)) older links from the same source."))
            }
        }
        .refreshable {
            Haptics.tap()
            if tab == .files { await transfers.refresh(client) } else { await loadAll() }
        }
        .task { await loadAll() }
        .task(id: tab == .files ? "" : q) {
            guard tab != .files, q.count >= 2 else { searchHits = []; searchingFullText = false; return }
            searchingFullText = true
            try? await Task.sleep(for: .milliseconds(240))
            guard !Task.isCancelled else { return }
            if let res = try? await client.vaultSearch(query: q), res.ok {
                searchHits = res.hits
            }
            searchingFullText = false
        }
    }

    @ViewBuilder
    private func sharesTabSections(filteredShares: [ShareAdminItem], dupGroups: [ShareDuplicateGroup]) -> some View {
        if let sharesError {
            Text(sharesError).font(.owBodyS).foregroundStyle(OW.danger).listRowBackground(Color.clear)
        }

        Section {
            HStack {
                Button(showingArchived ? tr("返回当前分享", "Back to current") : tr("已归档", "Archived")) {
                    showingArchived.toggle()
                    shareSelection = nil
                }
                Spacer()
                if organizing { ProgressView() }
                Button(shareSelection == nil ? tr("多选", "Select") : tr("取消", "Cancel")) {
                    shareSelection = shareSelection == nil ? ShareSelection() : nil
                }.disabled(shareSelection == nil && filteredShares.isEmpty)
            }
            .buttonStyle(.borderless)
            .frame(minHeight: 44)
            .disabled(organizing || cleaningDuplicates)
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    ForEach(ShareVisibilityFilter.allCases, id: \.self) { f in
                        Button {
                            Haptics.selection()
                            shareVisFilter = f
                        } label: {
                            Text(f.label)
                                .font(.owLabelS)
                                .foregroundStyle(shareVisFilter == f ? OW.accent : OW.textDim)
                                .padding(.horizontal, 10).padding(.vertical, 5)
                                .background(shareVisFilter == f ? OW.accent.opacity(0.14) : OW.surface1, in: Capsule())
                        }
                        .buttonStyle(.plain)
                    }
                    Button {
                        Haptics.selection()
                        hideExpiredShares.toggle()
                    } label: {
                        Text(tr("隐藏过期", "Hide expired"))
                            .font(.owLabelS)
                            .foregroundStyle(hideExpiredShares ? OW.accent : OW.textDim)
                            .padding(.horizontal, 10).padding(.vertical, 5)
                            .background(hideExpiredShares ? OW.accent.opacity(0.14) : OW.surface1, in: Capsule())
                    }
                    .buttonStyle(.plain)
                }
            }
            .listRowInsets(EdgeInsets(top: 6, leading: 16, bottom: 6, trailing: 16))
            .listRowBackground(Color.clear)
        }

        if !showingArchived && shareSelection == nil && !dupGroups.isEmpty {
            Section(tr("同源重复分享 (\(String(dupGroups.count)) 组)", "Duplicate source groups (\(String(dupGroups.count)))")) {
                ForEach(dupGroups) { g in
                    HStack(spacing: 10) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(g.label).font(.owBodyS.weight(.medium)).foregroundStyle(OW.text).lineLimit(1)
                            Text(tr("共 \(String(g.items.count)) 条 · 可清理 \(String(g.older.count)) 条（\(formatShareBytes(g.olderBytes))）",
                                    "\(String(g.items.count)) total · \(String(g.older.count)) older (\(formatShareBytes(g.olderBytes)))"))
                                .font(.owLabelS).foregroundStyle(OW.textDim)
                        }
                        Spacer()
                        Button(tr("清理旧版", "Clean")) {
                            Haptics.tap()
                            pendingCleanGroup = g
                        }
                        .font(.owLabelS.weight(.semibold))
                        .foregroundStyle(OW.warn)
                        .buttonStyle(.bordered)
                        .disabled(cleaningDuplicates || organizing || g.older.count > ShareSelection.limit)
                    }
                }
            }
        }

        if filteredShares.isEmpty {
            if sharesLoaded && sharesError == nil {
                Text(q.isEmpty
                     ? (showingArchived ? tr("暂无已归档的分享", "No archived shares") : tr("暂无符合条件的分享", "No matching shares"))
                     : tr("没有找到匹配「\(q)」的分享", "No shares match “\(q)”"))
                    .caption().listRowBackground(Color.clear)
            }
        } else {
            Section(tr("分享列表 (\(String(filteredShares.count)))", "Shares (\(String(filteredShares.count)))")) {
                ForEach(filteredShares) { item in
                    HStack(spacing: 8) {
                        shareRow(item)
                            .disabled(shareSelection?.full == true && shareSelection?.contains(item) == false)
                        if shareSelection == nil {
                            Menu {
                                Button(item.archived ? tr("恢复", "Restore") : tr("归档", "Archive"),
                                       systemImage: item.archived ? "tray.and.arrow.up" : "archivebox") {
                                    Task { await organize(item.archived ? .restore : .archive, [item]) }
                                }
                                Button(tr("删除", "Delete"), systemImage: "trash", role: .destructive) { deleting = [item] }
                            } label: {
                                Image(systemName: "ellipsis").frame(width: 44, height: 44).contentShape(Rectangle())
                            }.accessibilityLabel(tr("分享操作", "Share actions"))
                        }
                    }.disabled(organizing || cleaningDuplicates)
                }
            }
        }
    }

    private func shareRow(_ item: ShareAdminItem) -> some View {
        let val = shareValidityInfo(item)
        let rev = shareRevisionOf(item)
        let src = shareSourceLabel(item.source)
        let valColor: Color = {
            switch val.tone {
            case "expired": OW.danger
            case "soon": OW.warn
            default: OW.textDim
            }
        }()
        return Button {
            Haptics.tap()
            if shareSelection != nil { shareSelection?.toggle(item) }
            else { presentOW { selectedShare = item } }
        } label: {
            HStack {
                if let shareSelection {
                    Image(systemName: shareSelection.contains(item) ? "checkmark.circle.fill" : "circle")
                        .foregroundStyle(shareSelection.contains(item) ? OW.accent : OW.textDim)
                        .accessibilityHidden(true)
                }
                shareSummary(item, rev: rev, val: val, src: src, valColor: valColor)
            }
            .frame(minHeight: 56)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(shareSelection?.contains(item) == true ? .isSelected : [])
        .contextMenu {
            if shareSelection == nil { shareCopyMenu(item) }
        }
    }

    private func shareSummary(_ item: ShareAdminItem, rev: Int, val: ShareValidityInfo, src: String, valColor: Color) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Text(item.title.isEmpty ? item.slug : item.title)
                    .font(.owBodyM.weight(.medium))
                    .foregroundStyle(item.expired ? OW.textDim : OW.text)
                    .lineLimit(2)
                Spacer(minLength: 4)
                Text(shareVisibilityShortLabel(item.visibility))
                    .font(.owLabelS.weight(.semibold))
                    .foregroundStyle(item.visibility == "link" ? OW.warn : (item.visibility == "passcode" ? OW.accent : OW.textDim))
                    .padding(.horizontal, 6).padding(.vertical, 2)
                    .background(OW.surface2, in: Capsule())
            }
            if !item.summary.isEmpty {
                Text(item.summary).font(.owLabelS).foregroundStyle(OW.textDim).lineLimit(2)
            }
            HStack(spacing: 6) {
                Text("v\(String(rev))").font(.owLabelS.monospacedDigit()).foregroundStyle(OW.textDim)
                Text("·").foregroundStyle(OW.textDim)
                Text(val.text).font(.owLabelS).foregroundStyle(valColor)
                if !src.isEmpty {
                    Text("·").foregroundStyle(OW.textDim)
                    Text(src).font(.owLabelS).foregroundStyle(OW.textDim).lineLimit(1)
                }
                Spacer()
                Text(formatShareBytes(shareStorageBytes(item)))
                    .font(.owLabelS.monospacedDigit()).foregroundStyle(OW.textDim)
            }
        }
        .padding(.vertical, 3)
    }

    @ViewBuilder private func shareCopyMenu(_ item: ShareAdminItem) -> some View {
        let hasCode = item.visibility == "passcode" && !(item.passcode ?? "").isEmpty
        Button(
            hasCode ? tr("复制直达链接", "Copy direct link") : tr("复制链接", "Copy link"),
            systemImage: "doc.on.doc"
        ) {
            UIPasteboard.general.string = shareDirectUrl(item)
            Haptics.success()
            toast = hasCode ? tr("已复制带码直达链接", "Direct link copied") : tr("已复制链接", "Link copied")
        }
        Button(tr("复制分享信息", "Copy bundle"), systemImage: "square.and.arrow.up") {
            UIPasteboard.general.string = formatShareCopyBundle(item)
            Haptics.success()
            toast = tr("已复制分享信息", "Share info copied")
        }
        if hasCode {
            Button(tr("仅复制纯链", "Copy plain link"), systemImage: "link") {
                UIPasteboard.general.string = sharePlainUrl(item)
                Haptics.success()
                toast = tr("已复制纯链接", "Plain link copied")
            }
        }
    }

    private func shareActions(_ chosen: [ShareAdminItem], visible: [ShareAdminItem]) -> some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 16) {
                Button(chosen.count == visible.count ? tr("取消全选", "Clear all") : tr("全选", "Select all")) {
                    shareSelection?.toggleAll(visible)
                }.disabled(visible.isEmpty || visible.count > ShareSelection.limit)
                Text(tr("已选 \(String(chosen.count))", "\(String(chosen.count)) selected")).foregroundStyle(OW.textDim)
                Button(showingArchived ? tr("恢复", "Restore") : tr("归档", "Archive")) {
                    Task { await organize(showingArchived ? .restore : .archive, chosen) }
                }.disabled(chosen.isEmpty)
                Button(tr("删除", "Delete"), role: .destructive) {
                    deleting = chosen
                }.disabled(chosen.isEmpty)
                if visible.count > ShareSelection.limit {
                    Text(tr("每次最多选择 200 份", "Select up to 200 shares")).font(.owLabelS)
                }
            }
            .font(.owBodyM)
            .buttonStyle(.bordered)
            .controlSize(.large)
            .padding(.horizontal, 12).padding(.vertical, 6)
        }.disabled(organizing).background(.bar)
    }

    private func organize(_ operation: ShareOperation, _ items: [ShareAdminItem]) async {
        guard !organizing, !cleaningDuplicates else { return }
        guard tab == .shares, ShareSelection.stillListed(items, in: visibleShares) else {
            shareSelection = nil
            toast = tr("列表已变化，请重新核对", "The list changed. Review your selection.")
            return
        }
        organizing = true
        defer { organizing = false }
        do {
            let result = try await client.organizeShares(operation, items: items)
            sharesRequest += 1
            let tokens = Set(items.map(\.token))
            if operation == .delete {
                shares.removeAll { tokens.contains($0.token) }
            } else {
                for index in shares.indices where tokens.contains(shares[index].token) {
                    shares[index].archived = operation == .archive
                    shares[index].stateTag = result.tags?[shares[index].token] ?? ""
                }
            }
            shareSelection = nil
            sharesError = nil
            let n = String(result.count)
            switch operation {
            case .archive: toast = tr("已归档 \(n) 份分享，访问权限不变", "Archived \(n). Access stays unchanged.")
            case .restore: toast = tr("已恢复 \(n) 份分享", "Restored \(n) shares")
            case .delete:
                toast = (result.cleanupFailedCount ?? 0) > 0
                    ? tr("链接已删除，部分文件清理失败", "Links deleted. Some files could not be removed.")
                    : tr("已删除 \(n) 份分享", "Deleted \(n) shares")
            }
            Haptics.success()
        } catch {
            Haptics.error()
            toast = error.userMessage
            if (error as? ApiError)?.code != 400 {
                shareSelection = nil
                await loadShares()
            }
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

    private func loadAll() async {
        async let v: Void = loadVault()
        async let s: Void = loadShares()
        _ = await (v, s)
    }

    private func loadVault() async {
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
            if !prefs.tabs.isEmpty {
                let synced = LibraryTab.normalize(prefs.tabs)
                tabOrder = synced
                LibraryTab.saveCached(synced)
                if !userPickedTab, let first = synced.first {
                    tab = first
                }
            }
        }
        loaded = true
    }

    private func applyTabOrder(_ next: [LibraryTab]) {
        let normalized = LibraryTab.normalize(next.map(\.rawValue))
        guard normalized != tabOrder else { return }
        Haptics.selection()
        tabOrder = normalized
        LibraryTab.saveCached(normalized)
        Task {
            if let r = try? await client.vaultSaveTabs(normalized.map(\.rawValue)), r.ok, !r.tabs.isEmpty {
                let synced = LibraryTab.normalize(r.tabs)
                tabOrder = synced
                LibraryTab.saveCached(synced)
            } else {
                toast = tr("页签顺序保存失败", "Failed to save tab order")
            }
        }
    }

    private func loadShares() async {
        sharesRequest += 1
        let request = sharesRequest
        do {
            let res = try await client.shares(includeExpired: true)
            guard request == sharesRequest else { return }
            if res.ok {
                shares = res.shares
                shareSelection = nil
                sharesError = nil
            } else {
                sharesError = tr("分享列表加载失败", "Failed to load shares")
            }
        } catch {
            guard request == sharesRequest else { return }
            sharesError = error.userMessage
        }
        sharesLoaded = true
    }

    private func cleanDuplicateGroup(_ group: ShareDuplicateGroup) async {
        guard tab == .shares, ShareSelection.stillListed(group.items, in: visibleShares) else {
            toast = tr("列表已变化，请重新核对", "The list changed. Review your selection.")
            return
        }
        if group.older.allSatisfy({ !$0.stateTag.isEmpty }) {
            await organize(.delete, group.older)
            return
        }
        let ids = group.older.map(\.id)
        guard !ids.isEmpty, !cleaningDuplicates else { return }
        cleaningDuplicates = true
        defer { cleaningDuplicates = false; pendingCleanGroup = nil }
        do {
            let res = try await client.batchDeleteShares(ids: ids)
            if res.ok {
                let delSet = Set(res.deletedIds)
                shares.removeAll { delSet.contains($0.id) }
                Haptics.success()
                toast = tr("已清理 \(String(res.deletedIds.count)) 条旧版（释放 \(formatShareBytes(res.freedBytes))）",
                           "Cleaned \(String(res.deletedIds.count)) older shares (\(formatShareBytes(res.freedBytes)))")
            } else {
                Haptics.error()
                toast = res.msg.isEmpty ? tr("清理失败", "Cleanup failed") : res.msg
            }
        } catch {
            Haptics.error()
            toast = error.userMessage
        }
    }
}

private struct ShareDetailSheet: View {
    let client: OwnwardClient
    let share: ShareAdminItem
    let openRoute: (Route) -> Void
    let onUpdated: (ShareAdminItem) -> Void
    let onDeleted: (String, Bool) -> Void
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL

    @State private var item: ShareAdminItem
    @State private var titleDraft: String
    @State private var editingTitle = false
    @State private var showPasscode = false
    @State private var customExpiryDate: Date
    @State private var busy = false
    @State private var pendingRollback: ShareRevisionItem?
    @State private var confirmDelete = false
    @State private var toast: String?

    init(
        client: OwnwardClient,
        share: ShareAdminItem,
        openRoute: @escaping (Route) -> Void,
        onUpdated: @escaping (ShareAdminItem) -> Void,
        onDeleted: @escaping (String, Bool) -> Void
    ) {
        self.client = client
        self.share = share
        self.openRoute = openRoute
        self.onUpdated = onUpdated
        self.onDeleted = onDeleted
        _item = State(initialValue: share)
        _titleDraft = State(initialValue: share.title)
        let initDate: Date = {
            if !share.expired, let exp = share.expiresAt, let d = TimeFormat.parse(exp), d > Date() {
                return d
            }
            return Date().addingTimeInterval(7 * 86_400)
        }()
        _customExpiryDate = State(initialValue: initDate)
    }

    var body: some View {
        let val = shareValidityInfo(item)
        let expDay = formatShareExpiryDate(item.expiresAt)
        let hasDirectCode = item.visibility == "passcode" && !(item.passcode ?? "").isEmpty
        NavigationStack {
            List {
                Section(tr("基本信息", "Details")) {
                    if editingTitle {
                        HStack {
                            TextField(tr("分享标题", "Share title"), text: $titleDraft)
                                .textFieldStyle(.roundedBorder)
                            Button(tr("保存", "Save")) {
                                Task { await saveTitle() }
                            }
                            .disabled(busy || titleDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                        }
                    } else {
                        HStack {
                            Text(item.title.isEmpty ? item.slug : item.title)
                                .font(.owBodyM.weight(.semibold))
                                .foregroundStyle(OW.text)
                            Spacer()
                            Button(tr("改名", "Rename")) {
                                titleDraft = item.title
                                editingTitle = true
                            }
                            .font(.owLabelS).foregroundStyle(OW.accent)
                        }
                    }
                    if !item.summary.isEmpty {
                        Text(item.summary).font(.owBodyS).foregroundStyle(OW.textDim)
                    }
                    HStack {
                        Text(tr("版本与体积", "Revision & size")).font(.owLabelS).foregroundStyle(OW.textDim)
                        Spacer()
                        Text("v\(String(shareRevisionOf(item))) · \(formatShareBytes(shareStorageBytes(item)))")
                            .font(.owLabelS.monospacedDigit()).foregroundStyle(OW.text)
                    }
                    HStack {
                        Text(tr("有效期", "Validity")).font(.owLabelS).foregroundStyle(OW.textDim)
                        Spacer()
                        Text(expDay.isEmpty ? val.text : "\(val.text) (\(expDay))")
                            .font(.owLabelS)
                            .foregroundStyle(val.tone == "expired" ? OW.danger : (val.tone == "soon" ? OW.warn : OW.text))
                    }
                    if let src = item.source {
                        let label = shareSourceLabel(src)
                        if let tid = src.taskId, !tid.isEmpty {
                            Button {
                                Haptics.tap()
                                openRoute(.task(tid))
                            } label: {
                                HStack {
                                    Text(tr("来源会话", "Source session")).font(.owLabelS).foregroundStyle(OW.textDim)
                                    Spacer()
                                    Text(label.isEmpty ? tid : "\(label) · \(tid)")
                                        .font(.owLabelS).foregroundStyle(OW.accent).lineLimit(1)
                                    Image(systemName: "chevron.right").font(.system(size: 11)).foregroundStyle(OW.textDim)
                                }
                            }
                            .buttonStyle(.plain)
                        } else if let th = src.threadId, !th.isEmpty {
                            Button {
                                Haptics.tap()
                                openRoute(.assistant(focus: th))
                            } label: {
                                HStack {
                                    Text(tr("来源主对话", "Source main chat")).font(.owLabelS).foregroundStyle(OW.textDim)
                                    Spacer()
                                    Text(label.isEmpty ? tr("主对话", "Main chat") : label)
                                        .font(.owLabelS).foregroundStyle(OW.accent)
                                    Image(systemName: "chevron.right").font(.system(size: 11)).foregroundStyle(OW.textDim)
                                }
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }

                Section(tr("打开与复制", "Open & Copy")) {
                    Button {
                        Haptics.tap()
                        if let target = sharePreviewURL(item, base: client.base) { openURL(target) }
                        else { toast = tr("无法打开链接", "Could not open link") }
                    } label: {
                        Label(tr("在浏览器预览", "Preview in browser"), systemImage: "safari")
                    }
                    Button {
                        UIPasteboard.general.string = shareDirectUrl(item)
                        Haptics.success()
                        toast = hasDirectCode ? tr("已复制带码直达链接", "Direct link copied") : tr("已复制链接", "Link copied")
                    } label: {
                        Label(hasDirectCode ? tr("复制直达链接", "Copy direct link") : tr("复制链接", "Copy link"), systemImage: "doc.on.doc")
                    }
                    Button {
                        UIPasteboard.general.string = formatShareCopyBundle(item)
                        Haptics.success()
                        toast = tr("已复制标题、链接与访问码", "Copied share bundle")
                    } label: {
                        Label(tr("复制完整分享文案", "Copy full share bundle"), systemImage: "square.and.arrow.up")
                    }
                    if hasDirectCode {
                        Button {
                            UIPasteboard.general.string = sharePlainUrl(item)
                            Haptics.success()
                            toast = tr("已复制纯链接", "Plain link copied")
                        } label: {
                            Label(tr("仅复制纯链", "Copy plain link"), systemImage: "link")
                        }
                    }
                }

                Section(tr("访问权限与有效期", "Access & Expiry")) {
                    Picker(tr("可见性", "Visibility"), selection: Binding(
                        get: { item.visibility },
                        set: { next in Task { await patch(["visibility": .string(next)]) } }
                    )) {
                        Text(tr("私密（仅本人）", "Private")).tag("private")
                        Text(tr("凭码访问", "Passcode")).tag("passcode")
                        Text(tr("免登外发", "Public link")).tag("link")
                    }
                    .disabled(busy)

                    if item.visibility == "passcode" {
                        HStack {
                            Text(tr("访问码", "Passcode")).font(.owLabelS).foregroundStyle(OW.textDim)
                            Spacer()
                            if let code = item.passcode, !code.isEmpty {
                                Text(showPasscode ? code : "••••••")
                                    .font(.owMono)
                                Button(showPasscode ? tr("隐藏", "Hide") : tr("显示", "Show")) {
                                    showPasscode.toggle()
                                }
                                .font(.owLabelS).foregroundStyle(OW.accent)
                                Button(tr("复制", "Copy")) {
                                    UIPasteboard.general.string = code
                                    Haptics.success()
                                    toast = tr("已复制访问码", "Passcode copied")
                                }
                                .font(.owLabelS).foregroundStyle(OW.accent)
                            } else {
                                Text(tr("仅存哈希（重置后可带码）", "Hash only (reset to embed)"))
                                    .font(.owLabelS).foregroundStyle(OW.textDim)
                            }
                            Button(tr("重置", "Reset")) {
                                Task { await patch(["resetPasscode": .bool(true)]) }
                            }
                            .font(.owLabelS).foregroundStyle(OW.warn)
                            .disabled(busy)
                        }
                    }

                    VStack(alignment: .leading, spacing: 8) {
                        HStack(spacing: 6) {
                            Button(tr("1 天", "1d")) { Task { await patch(["expiresDays": .number(1)]) } }
                                .buttonStyle(.bordered)
                            Button(tr("7 天", "7d")) { Task { await patch(["expiresDays": .number(7)]) } }
                                .buttonStyle(.bordered)
                            Button(tr("30 天", "30d")) { Task { await patch(["expiresDays": .number(30)]) } }
                                .buttonStyle(.bordered)
                            Button(tr("90 天", "90d")) { Task { await patch(["expiresDays": .number(90)]) } }
                                .buttonStyle(.bordered)
                            Button(tr("永久", "Permanent")) { Task { await patch(["permanent": .bool(true)]) } }
                                .buttonStyle(.bordered)
                                .disabled(busy || item.expiresAt == nil)
                        }
                        .font(.owLabelS)
                        .disabled(busy)

                        HStack {
                            DatePicker(
                                tr("指定日期", "Custom date"),
                                selection: $customExpiryDate,
                                in: Calendar.current.startOfDay(for: Date())...,
                                displayedComponents: .date
                            )
                            .font(.owLabelS)
                            Button(tr("保存", "Save")) {
                                let dayStr = shareDateInputString(customExpiryDate)
                                Task { await patch(["expiresAt": .string(dayStr)]) }
                            }
                            .font(.owLabelS.weight(.semibold))
                            .buttonStyle(.bordered)
                            .disabled(busy)
                        }
                    }
                }

                if !item.revisions.isEmpty {
                    Section(tr("历史版本 (\(String(item.revisions.count)))", "Revisions (\(String(item.revisions.count)))")) {
                        ForEach(item.revisions) { rev in
                            HStack(spacing: 10) {
                                VStack(alignment: .leading, spacing: 2) {
                                    HStack(spacing: 6) {
                                        Text("v\(String(rev.revision))").font(.owBodyS.weight(.semibold).monospacedDigit())
                                        Text(formatShareBytes(rev.bytes)).font(.owLabelS).foregroundStyle(OW.textDim)
                                        if !rev.archivedAt.isEmpty {
                                            Text(TimeFormat.ago(iso: rev.archivedAt)).font(.owLabelS).foregroundStyle(OW.textDim)
                                        }
                                    }
                                    if let note = rev.changeNote, !note.isEmpty {
                                        Text(note).font(.owLabelS).foregroundStyle(OW.textDim).lineLimit(2)
                                    }
                                }
                                Spacer()
                                Button(tr("回滚", "Rollback")) {
                                    Haptics.tap()
                                    pendingRollback = rev
                                }
                                .font(.owLabelS.weight(.semibold))
                                .foregroundStyle(OW.accent)
                                .buttonStyle(.bordered)
                                .disabled(busy)
                            }
                        }
                    }
                }

                Section {
                    Button(role: .destructive) {
                        Haptics.warning()
                        confirmDelete = true
                    } label: {
                        Label(tr("删除此分享", "Delete share"), systemImage: "trash")
                    }
                    .disabled(busy)
                }
            }
            .listStyle(.insetGrouped)
            .scrollContentBackground(.hidden)
            .background(OW.bg)
            .navigationTitle(tr("分享详情", "Share details"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button(tr("完成", "Done")) { dismiss() }
                }
            }
            .toast($toast)
            .confirmationDialog(
                tr("确认回滚到历史版本？", "Rollback to this revision?"),
                isPresented: Binding(get: { pendingRollback != nil }, set: { if !$0 { pendingRollback = nil } }),
                titleVisibility: .visible
            ) {
                if let rev = pendingRollback {
                    Button(tr("回滚到 v\(String(rev.revision))", "Rollback to v\(String(rev.revision))")) {
                        Task { await rollback(to: rev.revision) }
                    }
                }
                Button(tr("取消", "Cancel"), role: .cancel) { pendingRollback = nil }
            }
            .confirmationDialog(
                tr("确定删除这个分享吗？", "Delete this share?"),
                isPresented: $confirmDelete,
                titleVisibility: .visible
            ) {
                Button(tr("删除", "Delete"), role: .destructive) {
                    Task { await deleteShare() }
                }
                Button(tr("取消", "Cancel"), role: .cancel) {}
            } message: {
                Text(tr("删除后原链接与历史快照都会失效，无法恢复。", "The link and snapshots will be permanently removed."))
            }
        }
    }

    private func saveTitle() async {
        let trimmed = titleDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        await patch(["title": .string(trimmed)])
        editingTitle = false
    }

    private func patch(_ body: [String: JSONValue]) async {
        guard !busy else { return }
        busy = true
        defer { busy = false }
        do {
            let res = try await client.updateShare(id: item.id, body: body)
            if res.ok, let updated = res.share {
                item = updated
                titleDraft = updated.title
                if !updated.expired, let exp = updated.expiresAt, let d = TimeFormat.parse(exp), d > Date() {
                    customExpiryDate = d
                }
                onUpdated(updated)
                Haptics.success()
                toast = res.generatedPasscode == true
                    ? tr("已更新并生成新访问码", "Updated with new passcode")
                    : tr("已更新", "Updated")
            } else {
                Haptics.error()
                toast = res.msg.isEmpty ? tr("更新失败", "Update failed") : res.msg
            }
        } catch {
            Haptics.error()
            toast = error.userMessage
        }
    }

    private func rollback(to revision: Int) async {
        guard !busy else { return }
        busy = true
        defer { busy = false; pendingRollback = nil }
        do {
            let res = try await client.rollbackShare(id: item.id, revision: revision)
            if res.ok, let updated = res.share {
                item = updated
                titleDraft = updated.title
                onUpdated(updated)
                Haptics.success()
                toast = tr("已回滚到 v\(String(revision))", "Rolled back to v\(String(revision))")
            } else {
                Haptics.error()
                toast = res.msg.isEmpty ? tr("回滚失败", "Rollback failed") : res.msg
            }
        } catch {
            Haptics.error()
            toast = error.userMessage
        }
    }

    private func deleteShare() async {
        guard !busy else { return }
        busy = true
        defer { busy = false }
        do {
            if !item.stateTag.isEmpty {
                let result = try await client.organizeShares(.delete, items: [item])
                Haptics.success()
                onDeleted(item.id, (result.cleanupFailedCount ?? 0) > 0)
                return
            }
            let res = try await client.deleteShare(id: item.id)
            if res.ok {
                Haptics.success()
                onDeleted(item.id, false)
            } else {
                Haptics.error()
                toast = res.msg.isEmpty ? tr("删除失败", "Delete failed") : res.msg
            }
        } catch {
            Haptics.error()
            toast = error.userMessage
        }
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
