package com.pico.spacedemo.content

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.pico.spatial.ui.design.Divider
import com.pico.spatial.ui.design.PicoTheme
import com.pico.spatial.ui.design.Text

/**
 * 把 Agent 的 Markdown 输出渲染成空间 UI 里的排版块。
 *
 * 只做「阅读」需要的子集：标题 / 段落 / 列表 / 代码块 / 引用 / 表格 / 分割线 /
 * 行内加粗、斜体、代码、删除线、链接；不做交互（链接不可点、折叠按纯文本）。
 * 超过 [maxChars] 字符或 [maxBlocks] 块时截断并提示，避免大输出拖慢空间窗口。
 */
@Composable
fun MarkdownText(
    markdown: String,
    modifier: Modifier = Modifier,
    maxChars: Int = Int.MAX_VALUE,
    maxBlocks: Int = Int.MAX_VALUE,
) {
    val blocks = remember(markdown) { parseMarkdown(markdown, maxChars, maxBlocks) }
    if (blocks.blocks.isEmpty()) {
        Text(
            text = "暂无输出",
            color = PicoTheme.colorScheme.labelSecondary,
            style = PicoTheme.typography.bodyMedium,
        )
        return
    }

    Column(
        modifier = modifier.fillMaxWidth(),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        blocks.blocks.forEach { block ->
            when (block) {
                is MdBlock.Heading -> Text(
                    text = annotatedInline(block.text, boldByDefault = true),
                    color = PicoTheme.colorScheme.labelPrimary,
                    style = PicoTheme.typography.titleLarge.copy(
                        fontSize = when (block.level) {
                            1 -> 26.sp
                            2 -> 22.sp
                            else -> 19.sp
                        },
                        fontWeight = FontWeight.SemiBold,
                    ),
                )

                is MdBlock.Paragraph -> Text(
                    text = annotatedInline(block.text),
                    color = PicoTheme.colorScheme.labelPrimary,
                    style = PicoTheme.typography.bodyMedium,
                )

                is MdBlock.Bullet -> block.items.forEach { item ->
                    BulletRow(marker = "•", text = item)
                }

                is MdBlock.Ordered -> block.items.forEachIndexed { index, item ->
                    BulletRow(marker = "${index + 1}.", text = item)
                }

                is MdBlock.Quote -> Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .background(PicoTheme.colorScheme.fillSecondary, RoundedCornerShape(8.dp))
                        .padding(horizontal = 12.dp, vertical = 8.dp),
                    verticalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    Text(
                        text = annotatedInline(block.text, italicByDefault = true),
                        color = PicoTheme.colorScheme.labelSecondary,
                        style = PicoTheme.typography.bodyMedium,
                    )
                }

                is MdBlock.Code -> Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .background(PicoTheme.colorScheme.fillSecondary, RoundedCornerShape(8.dp))
                        .padding(horizontal = 12.dp, vertical = 10.dp),
                ) {
                    Text(
                        text = block.text.trimEnd(),
                        color = PicoTheme.colorScheme.labelPrimary,
                        style = PicoTheme.typography.bodySmall.copy(
                            fontFamily = FontFamily.Monospace,
                            fontSize = 12.sp,
                        ),
                    )
                }

                is MdBlock.Table -> MdTable(block.rows)

                MdBlock.Rule -> Divider()
            }
        }

        if (blocks.truncated) {
            Text(
                text = "…（内容较长，仅显示前 ${blocks.blocks.size} 段）",
                color = PicoTheme.colorScheme.labelTertiary,
                style = PicoTheme.typography.bodySmall,
            )
        }
    }
}

@Composable
private fun BulletRow(marker: String, text: String) {
    Row(
        modifier = Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Text(
            text = marker,
            color = PicoTheme.colorScheme.labelSecondary,
            style = PicoTheme.typography.bodyMedium,
        )
        Text(
            text = annotatedInline(text),
            color = PicoTheme.colorScheme.labelPrimary,
            style = PicoTheme.typography.bodyMedium,
        )
    }
}

@Composable
private fun MdTable(rows: List<List<String>>) {
    if (rows.isEmpty()) return
    val columns = rows.maxOf { it.size }.coerceAtMost(4)
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .background(PicoTheme.colorScheme.fillSecondary, RoundedCornerShape(8.dp))
            .padding(10.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        rows.take(8).forEachIndexed { rowIndex, row ->
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                repeat(columns) { cellIndex ->
                    val cell = row.getOrNull(cellIndex)?.take(120).orEmpty()
                    Text(
                        modifier = Modifier.weight(1f),
                        text = annotatedInline(cell, boldByDefault = rowIndex == 0),
                        color = if (rowIndex == 0) {
                            PicoTheme.colorScheme.labelPrimary
                        } else {
                            PicoTheme.colorScheme.labelSecondary
                        },
                        style = PicoTheme.typography.bodySmall,
                    )
                }
            }
            if (rowIndex == 0) Divider()
        }
        if (rows.size > 8) {
            Text(
                text = "…（表格共 ${rows.size} 行，已截断）",
                color = PicoTheme.colorScheme.labelTertiary,
                style = PicoTheme.typography.bodySmall,
            )
        }
    }
}

// region 行内 Markdown → AnnotatedString

private fun annotatedInline(
    raw: String,
    boldByDefault: Boolean = false,
    italicByDefault: Boolean = false,
): AnnotatedString = buildAnnotatedString {
    val codeBg: Color = Color(0x1F6B7280)
    var index = 0
    while (index < raw.length) {
        val char = raw[index]
        when {
            raw.startsWith("**", index) || raw.startsWith("__", index) -> {
                val end = raw.indexOf(if (raw.startsWith("**", index)) "**" else "__", index + 2)
                if (end > index + 2) {
                    withStyle(SpanStyle(fontWeight = FontWeight.Bold)) {
                        append(inlineText(raw.substring(index + 2, end)))
                    }
                    index = end + 2
                } else {
                    append(char)
                    index++
                }
            }

            raw.startsWith("~~", index) -> {
                val end = raw.indexOf("~~", index + 2)
                if (end > index + 2) {
                    withStyle(SpanStyle(textDecoration = TextDecoration.LineThrough)) {
                        append(inlineText(raw.substring(index + 2, end)))
                    }
                    index = end + 2
                } else {
                    append(char)
                    index++
                }
            }

            char == '`' -> {
                val end = raw.indexOf('`', index + 1)
                if (end > index + 1) {
                    withStyle(
                        SpanStyle(
                            fontFamily = FontFamily.Monospace,
                            background = codeBg,
                        ),
                    ) {
                        append(raw.substring(index + 1, end))
                    }
                    index = end + 1
                } else {
                    append(char)
                    index++
                }
            }

            raw.startsWith("![", index) -> {
                // 图片：只显示 alt 文本
                val altEnd = raw.indexOf("](", index + 2)
                if (altEnd > index + 2) {
                    val urlEnd = raw.indexOf(')', altEnd + 2)
                    if (urlEnd > altEnd + 2) {
                        append(inlineText(raw.substring(index + 2, altEnd)))
                        index = urlEnd + 1
                    } else {
                        append(char); index++
                    }
                } else {
                    append(char); index++
                }
            }

            char == '[' -> {
                val textEnd = raw.indexOf("](", index + 1)
                if (textEnd > index + 1) {
                    val urlEnd = raw.indexOf(')', textEnd + 2)
                    if (urlEnd > textEnd + 2) {
                        withStyle(SpanStyle(textDecoration = TextDecoration.Underline)) {
                            append(inlineText(raw.substring(index + 1, textEnd)))
                        }
                        index = urlEnd + 1
                    } else {
                        append(char); index++
                    }
                } else {
                    append(char); index++
                }
            }

            char == '*' || char == '_' -> {
                val marker = char.toString()
                val end = raw.indexOf(marker, index + 1)
                if (end > index + 1) {
                    withStyle(SpanStyle(fontStyle = FontStyle.Italic)) {
                        append(inlineText(raw.substring(index + 1, end)))
                    }
                    index = end + 1
                } else {
                    append(char)
                    index++
                }
            }

            else -> {
                append(char)
                index++
            }
        }
    }
    if (boldByDefault) addStyle(SpanStyle(fontWeight = FontWeight.Bold), 0, length)
    if (italicByDefault) addStyle(SpanStyle(fontStyle = FontStyle.Italic), 0, length)
}

/** 去掉行内残余的 HTML 标签与反斜杠转义，保留可读文本。 */
private fun inlineText(text: String): String {
    val withoutTags = Regex("<[^>]{1,120}>").replace(text, "")
    return withoutTags.replace("\\", "")
}

// endregion

// region 块级 Markdown 解析

private sealed interface MdBlock {
    data class Heading(val level: Int, val text: String) : MdBlock
    data class Paragraph(val text: String) : MdBlock
    data class Bullet(val items: List<String>) : MdBlock
    data class Ordered(val items: List<String>) : MdBlock
    data class Quote(val text: String) : MdBlock
    data class Code(val text: String) : MdBlock
    data class Table(val rows: List<List<String>>) : MdBlock
    data object Rule : MdBlock
}

private data class MdParseResult(val blocks: List<MdBlock>, val truncated: Boolean)

private fun parseMarkdown(source: String, maxChars: Int, maxBlocks: Int): MdParseResult {
    val normalized = source
        .replace("\r\n", "\n")
        .replace('\r', '\n')
        .replace(Regex("\\u001B\\[[0-9;]*m"), "")
        .trim()
    if (normalized.isBlank()) return MdParseResult(emptyList(), false)

    val lines = normalized.split('\n')
    val blocks = mutableListOf<MdBlock>()
    var chars = 0
    var truncated = false

    fun push(block: MdBlock): Boolean {
        blocks.add(block)
        chars += blockLength(block)
        if (blocks.size >= maxBlocks || chars >= maxChars) {
            truncated = true
            return false
        }
        return true
    }

    var index = 0
    while (index < lines.size) {
        val rawLine = lines[index]
        val line = rawLine.trimEnd()
        val trimmed = line.trim()

        if (trimmed.isEmpty()) {
            index++
            continue
        }

        // 代码块
        if (trimmed.startsWith("```")) {
            val code = StringBuilder()
            index++
            while (index < lines.size && !lines[index].trim().startsWith("```")) {
                code.appendLine(lines[index])
                index++
            }
            if (index < lines.size) index++
            if (!push(MdBlock.Code(code.toString().trimEnd()))) break
            continue
        }

        // 分割线
        if (Regex("^([-*_])\\1{2,}$").matches(trimmed)) {
            if (!push(MdBlock.Rule)) break
            index++
            continue
        }

        // 标题
        val heading = Regex("^(#{1,6})\\s+(.*)$").find(trimmed)
        if (heading != null) {
            if (!push(MdBlock.Heading(heading.groupValues[1].length, heading.groupValues[2]))) break
            index++
            continue
        }

        // 引用
        if (trimmed.startsWith(">")) {
            val quote = mutableListOf<String>()
            while (index < lines.size && lines[index].trim().startsWith(">")) {
                quote.add(lines[index].trim().removePrefix(">").trim())
                index++
            }
            if (!push(MdBlock.Quote(quote.joinToString("\n")))) break
            continue
        }

        // 无序列表
        if (Regex("^[-*+]\\s+.*").matches(trimmed)) {
            val items = mutableListOf<String>()
            while (index < lines.size && Regex("^[-*+]\\s+.*").matches(lines[index].trim())) {
                items.add(lines[index].trim().replaceFirst(Regex("^[-*+]\\s+"), ""))
                index++
            }
            if (!push(MdBlock.Bullet(items))) break
            continue
        }

        // 有序列表
        if (Regex("^\\d+[.)]\\s+.*").matches(trimmed)) {
            val items = mutableListOf<String>()
            while (index < lines.size && Regex("^\\d+[.)]\\s+.*").matches(lines[index].trim())) {
                items.add(lines[index].trim().replaceFirst(Regex("^\\d+[.)]\\s+"), ""))
                index++
            }
            if (!push(MdBlock.Ordered(items))) break
            continue
        }

        // 表格（当前行含 | 且下一行是分隔行）
        if (trimmed.contains('|') && index + 1 < lines.size &&
            Regex("^\\|?\\s*:?-{2,}:?\\s*(\\|\\s*:?-{2,}:?\\s*)*\\|?$").matches(lines[index + 1].trim())
        ) {
            val rows = mutableListOf<List<String>>()
            rows.add(splitTableRow(trimmed))
            index += 2
            while (index < lines.size && lines[index].contains('|') && lines[index].trim().isNotEmpty()) {
                rows.add(splitTableRow(lines[index].trim()))
                index++
            }
            if (!push(MdBlock.Table(rows))) break
            continue
        }

        // 普通段落：合并连续行
        val paragraph = mutableListOf<String>()
        while (index < lines.size) {
            val current = lines[index].trim()
            if (current.isEmpty() || current.startsWith("```") || current.startsWith("#") ||
                current.startsWith(">") || Regex("^[-*+]\\s+.*").matches(current) ||
                Regex("^\\d+[.)]\\s+.*").matches(current) ||
                Regex("^([-*_])\\1{2,}$").matches(current) ||
                (current.contains('|') && index + 1 < lines.size && lines[index + 1].trim().startsWith("|"))
            ) {
                break
            }
            paragraph.add(current)
            index++
        }
        if (paragraph.isEmpty()) {
            index++
            continue
        }
        if (!push(MdBlock.Paragraph(paragraph.joinToString(" ")))) break
    }

    return MdParseResult(blocks, truncated)
}

private fun splitTableRow(row: String): List<String> =
    row.trim().trim('|').split('|').map { it.trim() }

private fun blockLength(block: MdBlock): Int = when (block) {
    is MdBlock.Heading -> block.text.length
    is MdBlock.Paragraph -> block.text.length
    is MdBlock.Bullet -> block.items.sumOf { it.length }
    is MdBlock.Ordered -> block.items.sumOf { it.length }
    is MdBlock.Quote -> block.text.length
    is MdBlock.Code -> block.text.length
    is MdBlock.Table -> block.rows.sumOf { row -> row.sumOf { it.length } }
    MdBlock.Rule -> 0
}

/**
 * 把 Markdown 压成单行纯文本，用于看板卡片等只需要摘要的位置，
 * 避免出现 `##`、`**`、表格竖线之类的原始标记。
 */
internal fun markdownToPlain(source: String): String {
    var text = source
        .replace("\r\n", "\n")
        .replace('\r', '\n')
        .replace(Regex("\\u001B\\[[0-9;]*m"), "")
    text = Regex("(?s)```[^\\n]*\\n(.*?)```").replace(text) { it.groupValues[1] }
    text = Regex("```[^\\n]*").replace(text, "")
    text = Regex("!\\[([^\\]]*)]\\([^)]*\\)").replace(text, "$1")
    text = Regex("\\[([^\\]]+)]\\([^)]*\\)").replace(text, "$1")
    text = Regex("`([^`]*)`").replace(text, "$1")
    text = Regex("<[^>]{1,120}>").replace(text, "")
    text = Regex("^\\s{0,3}#{1,6}\\s+", RegexOption.MULTILINE).replace(text, "")
    text = Regex("^\\s*[-*+]\\s+", RegexOption.MULTILINE).replace(text, "· ")
    text = Regex("^\\s*\\d+[.)]\\s+", RegexOption.MULTILINE).replace(text, "")
    text = Regex("^\\s*>\\s?", RegexOption.MULTILINE).replace(text, "")
    text = Regex("^\\s*\\|?(\\s*:?-{2,}:?\\s*\\|)+\\s*$", RegexOption.MULTILINE).replace(text, "")
    text = text.replace('|', ' ')
    text = Regex("(\\*\\*|__|~~)").replace(text, "")
    text = Regex("(?<!\\w)[*_](?=\\S)|(?<=\\S)[*_](?!\\w)").replace(text, "")
    text = Regex("\\s+").replace(text, " ").trim()
    return text
}
