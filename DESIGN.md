# Apple-inspired 仓库资料库

参考用户指定的 [Apple Design Skill](https://github.com/maoemao/apple-design-skill)，应用在现有 HTML/CSS 本地网页中。目标是让人快速找到、标记和整理自己的代码收藏。采用个人资料库的侧栏与内容布局，保留一个搜索入口和已有工作流程。

## 设计复核

原页面的深蓝灰、大标题、多层白色容器更偏通用后台；选中态、控件层级和卡片字重也不统一。这次用安静的系统排版和明确的蓝色选中态表达收藏资料库，而不是营销页面。

- `layout.md › Visual hierarchy`："Group related items to clearly express related information or functions." 搜索紧接工具栏，说明与用途保留在卡片内，次要数据收进「资料信息」。
- `materials.md › Liquid Glass`："Don’t use Liquid Glass in the content layer." 模糊只用于侧栏、模态遮罩和 Toast 等功能层，仓库内容卡片保持实色。
- `buttons.md › Style`：主要操作用蓝色，其余操作使用中性表面；保留原来的按钮名称和功能。
- `dark-mode.md › Best practices`："Avoid offering an app-specific appearance setting." 深浅色跟随系统，不增加额外主题切换。
- `accessibility.md › Vision`：检查实际色值的对比度，提供焦点轮廓、提高对比度和减少透明度的响应。
- `motion.md › Best practices`：仅使用 140ms 的颜色/阴影反馈，减少动态效果时关闭过渡，不引入卡片飞入或弹跳。

此处使用 Web 的 CSS 语义变量、系统字体和自绘 SVG 图标；不冒充原生窗口或伪造系统窗口按钮。

## 视觉变量

| 角色 | 浅色 | 深色 |
| --- | --- | --- |
| 页面 | `#f5f5f7` | `#161617` |
| 内容表面 | `#ffffff` | `#242426` |
| 主要文字 | `#1d1d1f` | `#f5f5f7` |
| 次要文字 | `#62626b` | `#adadb5` |
| 主按钮 | `#0066cc` + 白字 | 相同 |
| 标签文字/底色 | `#0052a4` / `#eaf3ff` | `#91c4ff` / `#22374e` |

测得对比度：主要文字/白底 16.83:1；浅色次要文字/页面 5.54:1；白字主按钮 5.57:1；浅色标签 6.84:1；深色次要文字 6.95:1；深色标签 6.69:1。用途 Tag 仍有文字区分，不仅依靠颜色。

系统字体为正文和控件提供一致字形，正文 16px，导航/控件 14px，次要元数据 11–13px。窄屏输入不低于 16px，主要触摸目标不小于 44px。

桌面：主题侧栏 | 工具栏、搜索、仓库网格。窄屏：主题横向导航在上，搜索和单列仓库在下。长名称可以换行，操作按钮可以折行。

保留的交互：多主题、多用途、备注、Hybrid RAG、本地降级、只由操作触发的配置 Toast、点击遮罩关闭详情、整理结果弹框。
