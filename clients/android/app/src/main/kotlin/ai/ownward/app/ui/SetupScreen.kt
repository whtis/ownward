package ai.ownward.app.ui

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Delete
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import ai.ownward.app.data.OwnwardClient
import ai.ownward.app.data.ServerProfile
import ai.ownward.app.data.ServerProfileException
import ai.ownward.app.data.ServerProfilesLogic
import ai.ownward.app.data.Settings
import ai.ownward.app.ui.theme.ownwardColors
import kotlinx.coroutines.launch

/** 首次配置或删除活跃设备后的未连接引导页：支持点选其余已保存设备或新增设备 */
@Composable
fun SetupScreen(
    settings: Settings,
    savedProfiles: List<ServerProfile> = emptyList(),
    savedTokens: Map<String, String> = emptyMap(),
) {
    var name by rememberSaveable { mutableStateOf("") }
    var url by rememberSaveable { mutableStateOf("") }
    var token by remember { mutableStateOf("") }
    var testing by remember { mutableStateOf(false) }
    var switchingId by remember { mutableStateOf<String?>(null) }
    var error by remember { mutableStateOf<String?>(null) }
    val scope = rememberCoroutineScope()

    Column(
        Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .imePadding()
            .padding(24.dp),
        verticalArrangement = Arrangement.Center,
    ) {
        Text("Ownward", style = MaterialTheme.typography.headlineLarge, fontWeight = FontWeight.Bold)
        Text(
            tr("连接你的 ownward daemon", "Connect your ownward daemon"),
            style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )

        if (savedProfiles.isNotEmpty()) {
            Spacer(Modifier.height(20.dp))
            SectionHeader(tr("已保存的设备", "Saved devices"))
            Surface(
                shape = MaterialTheme.shapes.medium,
                color = MaterialTheme.colorScheme.surface,
                modifier = Modifier.fillMaxWidth(),
            ) {
                Column {
                    savedProfiles.forEachIndexed { idx, profile ->
                        if (idx > 0) HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
                        val busyThis = switchingId == profile.id
                        Row(
                            Modifier
                                .fillMaxWidth()
                                .clickable(enabled = !testing && switchingId == null) {
                                    switchingId = profile.id
                                    error = null
                                    scope.launch {
                                        val probe = OwnwardClient(profile.baseUrl, savedTokens[profile.id].orEmpty())
                                        try {
                                            val st = probe.state()
                                            settings.activateDevice(profile.id, fallbackHostName = st.hostName)
                                        } catch (e: Exception) {
                                            error = e.message ?: tr("连接失败", "Connection failed")
                                        } finally {
                                            probe.close()
                                            switchingId = null
                                        }
                                    }
                                }
                                .padding(start = 14.dp, end = 4.dp, top = 10.dp, bottom = 10.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                Text(
                                    profile.displayName,
                                    style = MaterialTheme.typography.bodyMedium,
                                    fontWeight = FontWeight.Medium,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                                Text(
                                    profile.baseUrl,
                                    style = MaterialTheme.typography.bodySmall.copy(fontFamily = FontFamily.Monospace),
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                            Spacer(Modifier.width(8.dp))
                            if (busyThis) {
                                CircularProgressIndicator(Modifier.size(16.dp), strokeWidth = 2.dp)
                            } else {
                                Text(
                                    tr("连接", "Connect"),
                                    style = MaterialTheme.typography.labelMedium,
                                    color = ownwardColors.Accent,
                                )
                            }
                            IconButton(
                                enabled = !testing && switchingId == null,
                                onClick = {
                                    scope.launch {
                                        try {
                                            settings.deleteDevice(profile.id)
                                        } catch (e: ServerProfileException.SecureStorage) {
                                            error = e.message
                                        }
                                    }
                                },
                            ) {
                                Icon(
                                    Icons.Outlined.Delete,
                                    contentDescription = tr("删除设备", "Delete device"),
                                    tint = MaterialTheme.colorScheme.onSurfaceVariant,
                                    modifier = Modifier.size(18.dp),
                                )
                            }
                        }
                    }
                }
            }
        }

        Spacer(Modifier.height(24.dp))
        OutlinedTextField(
            value = name,
            onValueChange = { name = it },
            label = { Text(tr("设备名称（可选）", "Device name (optional)")) },
            placeholder = { Text(tr("留空则自动使用主机名", "Leave blank to use host name")) },
            singleLine = true,
            enabled = !testing && switchingId == null,
            modifier = Modifier.fillMaxWidth(),
        )
        Spacer(Modifier.height(12.dp))
        OutlinedTextField(
            value = url,
            onValueChange = { url = it },
            label = { Text(tr("服务地址", "Server address")) },
            placeholder = { Text(tr("https://your-domain 或 http://192.168.x.x:4517", "https://your-domain or http://192.168.x.x:4517")) },
            singleLine = true,
            enabled = !testing && switchingId == null,
            modifier = Modifier.fillMaxWidth(),
        )
        Spacer(Modifier.height(12.dp))
        OutlinedTextField(
            value = token,
            onValueChange = { token = it },
            label = { Text("API Token") },
            supportingText = { Text(tr("daemon 机器上 data/secrets/api-token.txt 的内容；本地/免鉴权部署可留空", "The contents of data/secrets/api-token.txt on the daemon machine; leave empty for local or no-auth setups")) },
            visualTransformation = PasswordVisualTransformation(),
            singleLine = true,
            enabled = !testing && switchingId == null,
            modifier = Modifier.fillMaxWidth(),
        )
        Spacer(Modifier.height(20.dp))
        if (error != null) {
            Text(error!!, color = ownwardColors.Danger, style = MaterialTheme.typography.bodySmall)
            Spacer(Modifier.height(8.dp))
        }
        Button(
            onClick = {
                val normalized = ServerProfilesLogic.normalizeUrl(url)
                if (normalized == null) {
                    error = ServerProfileException.InvalidUrl().message
                    return@Button
                }
                val enteredToken = token.trim()
                val probeToken = enteredToken.ifEmpty {
                    val same = savedProfiles.firstOrNull { ServerProfilesLogic.sameUrl(it.baseUrl, normalized) }
                    same?.let { savedTokens[it.id] }.orEmpty()
                }
                testing = true; error = null
                scope.launch {
                    val probe = OwnwardClient(normalized, probeToken)
                    try {
                        val st = probe.state()
                        val resolvedName = name.trim().ifEmpty { st.hostName.orEmpty() }
                        settings.addOrUpdateDevice(
                            baseUrl = normalized,
                            token = enteredToken,
                            name = resolvedName,
                            activate = true,
                        )
                    } catch (e: Exception) {
                        error = e.message ?: tr("连接失败", "Connection failed")
                    } finally {
                        probe.close()
                        testing = false
                    }
                }
            },
            enabled = !testing && switchingId == null && url.isNotBlank(),  // token 可留空：本地直连（adb reverse/局域网免鉴权）不需要
            modifier = Modifier.fillMaxWidth(),
        ) {
            if (testing) CircularProgressIndicator(Modifier.height(18.dp)) else Text(tr("连接", "Connect"))
        }
    }
}
