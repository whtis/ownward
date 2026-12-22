package ai.ownward.app.ui.theme

import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Shapes
import androidx.compose.material3.Typography
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.ReadOnlyComposable
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

// 移动端纸墨 / 石墨色板（与 iOS OW 同值）：低噪声、层级靠留白与字重，
// 蓝色只用于焦点/链接/状态；语义色固定，不随系统 Dynamic Color 漂移。
// 深浅两套值跟随系统深浅色切换，通过 ownwardColors 在组合内取当前套。
// 属性名保持大写开头是为了和旧 object OwnwardColors 的几十处调用点兼容。
@Immutable
data class OwnwardPalette(
    val Bg: Color,
    val Surface1: Color,
    val Surface2: Color,
    val Surface3: Color,
    val UserBubble: Color,
    val Text: Color,
    val TextSecondary: Color,
    val TextDim: Color,
    val Outline: Color,
    val OutlineFaint: Color,
    val Accent: Color,
    val Success: Color,
    val Warn: Color,
    val Danger: Color,
)

private val DarkPalette = OwnwardPalette(
    Bg = Color(0xFF0F1012),
    Surface1 = Color(0xFF17191D),
    Surface2 = Color(0xFF202329),
    Surface3 = Color(0xFF282C32),
    UserBubble = Color(0xFF172539),
    Text = Color(0xFFE6E4DF),
    TextSecondary = Color(0xFFA8A59E),
    TextDim = Color(0xFFA19F99),
    Outline = Color(0xFF30343A),
    OutlineFaint = Color(0xFF24272C),
    Accent = Color(0xFF6EA3F0),
    Success = Color(0xFF56C991),
    Warn = Color(0xFFE8AE62),
    Danger = Color(0xFFF0717E),
)

// 浅色值都按白底 4.5:1 左右的对比度挑的，语义色比深色套整体压暗一档。
private val LightPalette = OwnwardPalette(
    Bg = Color(0xFFFBFAF7),
    Surface1 = Color(0xFFF1EFEA),
    Surface2 = Color(0xFFECE9E2),
    Surface3 = Color(0xFFE7E3DB),
    UserBubble = Color(0xFFE6EFF9),
    Text = Color(0xFF1B1A17),
    TextSecondary = Color(0xFF5A574F),
    TextDim = Color(0xFF69655E),
    Outline = Color(0xFFD6D1C7),
    OutlineFaint = Color(0xFFE6E2DA),
    Accent = Color(0xFF176FC1),
    Success = Color(0xFF1A7F4E),
    Warn = Color(0xFF9D501D),
    Danger = Color(0xFFC73342),
)

val LocalOwnwardColors = staticCompositionLocalOf { DarkPalette }

/** 当前深浅色对应的色板，用法同旧 object：ownwardColors.Accent（仅组合内可取）。 */
val ownwardColors: OwnwardPalette
    @Composable @ReadOnlyComposable get() = LocalOwnwardColors.current

private val DarkScheme = darkColorScheme(
    primary = DarkPalette.Accent,
    onPrimary = Color(0xFF0A1930),
    secondary = DarkPalette.Success,
    onSecondary = Color(0xFF07201A),
    error = DarkPalette.Danger,
    onError = Color(0xFF2B0A10),
    background = DarkPalette.Bg,
    onBackground = DarkPalette.Text,
    surface = DarkPalette.Surface1,
    onSurface = DarkPalette.Text,
    surfaceVariant = DarkPalette.Surface2,
    onSurfaceVariant = DarkPalette.TextDim,
    surfaceContainerHighest = DarkPalette.Surface3,
    surfaceContainer = DarkPalette.Surface1,
    primaryContainer = Color(0xFF23405F), // FAB 等容器色，跟随强调蓝
    onPrimaryContainer = Color(0xFFCBE1FF),
    outline = DarkPalette.Outline,
    outlineVariant = DarkPalette.OutlineFaint,
)

private val LightScheme = lightColorScheme(
    primary = LightPalette.Accent,
    onPrimary = Color(0xFFFFFFFF),
    secondary = LightPalette.Success,
    onSecondary = Color(0xFFFFFFFF),
    error = LightPalette.Danger,
    onError = Color(0xFFFFFFFF),
    background = LightPalette.Bg,
    onBackground = LightPalette.Text,
    surface = LightPalette.Surface1,
    onSurface = LightPalette.Text,
    surfaceVariant = LightPalette.Surface2,
    onSurfaceVariant = LightPalette.TextDim,
    surfaceContainerHighest = LightPalette.Surface3,
    surfaceContainer = LightPalette.Surface1,
    primaryContainer = Color(0xFFD9E7FC),
    onPrimaryContainer = Color(0xFF143C74),
    outline = LightPalette.Outline,
    outlineVariant = LightPalette.OutlineFaint,
)

// 排版 token：消息正文 bodyLarge 16/24、列表正文 bodyMedium 15/21、辅助 bodySmall 13/18，
// 标题靠字重不靠加粗放大；空态问候 headlineMedium 28/34。
private val OwnwardType = Typography(
    bodyLarge = TextStyle(fontSize = 16.sp, lineHeight = 24.sp),
    bodyMedium = TextStyle(fontSize = 15.sp, lineHeight = 21.sp),
    bodySmall = TextStyle(fontSize = 13.sp, lineHeight = 18.sp),
    labelLarge = TextStyle(fontSize = 13.sp, lineHeight = 18.sp, fontWeight = FontWeight.Medium),
    labelMedium = TextStyle(fontSize = 12.sp, lineHeight = 16.sp, fontWeight = FontWeight.Medium),
    labelSmall = TextStyle(fontSize = 11.sp, lineHeight = 15.sp, fontWeight = FontWeight.Medium),
    titleLarge = TextStyle(fontSize = 20.sp, lineHeight = 26.sp, fontWeight = FontWeight.SemiBold),
    titleMedium = TextStyle(fontSize = 17.sp, lineHeight = 22.sp, fontWeight = FontWeight.SemiBold),
    titleSmall = TextStyle(fontSize = 15.sp, lineHeight = 20.sp, fontWeight = FontWeight.Medium),
    headlineMedium = TextStyle(fontSize = 28.sp, lineHeight = 34.sp, fontWeight = FontWeight.Medium),
)

private val OwnwardShapes = Shapes(
    extraSmall = RoundedCornerShape(6.dp),
    small = RoundedCornerShape(8.dp),
    medium = RoundedCornerShape(12.dp),
    large = RoundedCornerShape(16.dp),
    extraLarge = RoundedCornerShape(24.dp),
)

@Composable
fun OwnwardTheme(content: @Composable () -> Unit) {
    val dark = isSystemInDarkTheme()
    CompositionLocalProvider(LocalOwnwardColors provides if (dark) DarkPalette else LightPalette) {
        MaterialTheme(
            colorScheme = if (dark) DarkScheme else LightScheme,
            shapes = OwnwardShapes,
            typography = OwnwardType,
            content = content,
        )
    }
}
