# 事故记录：u-claw 的 1,760 star 被可见性变更清空（2026-11）

> 本文记录一次真实的 GitHub 行为事故、全库排查结果与防复发规则。
> 对外可公开引用：这是可复现的、有证据链的运维案例。

## 一句话

2026-11-14 我把 `u-claw` 从 public 改成 private，GitHub 按规则清空了它约 **1,760 个 star**。
这是平台设计行为，不是 bug，也不会因为改回 public 而自动恢复。

## 为什么会发生

GitHub 官方文档明确写着（[Setting repository visibility](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/managing-repository-settings/setting-repository-visibility)）：

> **Changing from public to private** — Stars and watchers for this repository will be **erased**, which will affect repository rankings.

两个方向都会清：

| 方向 | 结果 |
|---|---|
| public → private | star / watcher **被清除** |
| private → public | 同样会清（换向也会重置） |

同类先例：Hexo 2026-05 误把 `hexojs/hexo` 转私有，14 年积累的 **41k star 当场清零**，5 天后由 GitHub Support 人工恢复。

## 本仓时间线（可核验）

| 时间（UTC） | 事件 | 证据 |
|---|---|---|
| 2026-03-09 | 建仓 | API `created_at` |
| 2026-11-03 | 内部记录「u-claw 1,760 star」 | 私有运营记录（当时仓仍为 public） |
| **2026-11-14 23:15:36** | **public → private，star 被清空** | API `updated_at` |
| 2026-11-15 | 提交 `419a719` 删除含 token 的运维脚本 | commit message |
| 2026-12-11 | private → public，重新公开 | `visibility=public` |

排查依据是 **`updated_at` 远晚于 `pushed_at`**：没有任何代码推送，但仓库元数据被改动——可见性变更正是这一类操作。

## 全库排查（2026-12-11，账号下 476 个仓：231 公开 / 245 私有）

用上面的签名扫全部私有仓，发现**两批集中操作**：

### 批次 A：2026-11-14 22:57–23:15（与 u-claw 同一窗口，18 分钟 7 个仓）

| 更新时间 | 仓库 | star |
|---|---|---|
| 22:57:53 | Room-Market | 0 |
| 22:57:59 | clawme | 0 |
| 22:58:23 | u-hermes | 0 |
| 23:14:50 | test | 0 |
| 23:14:55 | data_clean_dosen | 0 |
| 23:14:55 | wuwa-mountain-song | 0 |
| **23:15:36** | **u-claw** | **≈1,760 ← 唯一有损失的** |

### 批次 B：2026-11-19 02:28–02:29（2 分钟 7 个仓）

Pengchi-MedEquip-Pro、Snap-Speak-Learn…、web3-pay-sdk、DirtyHands、chongji-ios、Room-Market2、duogamebox-beta —— 全部 star=0。

### 其余零散

web3- / web3-wallet-cleaner-idea-archive（11-29）、u-king-os-legacy（08-31）、u-hermes-portable-legacy-empty（05-27）、ai-optimize-master-private（11-06）。

**结论：14 个仓在两次批量操作里被转私有，但只有 u-claw 有 star 可丢。其余仓 star=0，无实际损失。**

## 恢复状态

- 仓库已于 2026-12-11 转回 public
- star 恢复需要 GitHub Support 人工操作，已提交工单
- 已知门槛：**GitHub 免费（Free）个人账号不含人工技术支持**，工单会被自动关闭；需 Pro / Team / Enterprise 计划

## 防复发规则（写进流程）

1. **转私有前，先记下 star / watcher / fork 数**，并截图存档；这三个数一旦清空无法靠改回 public 找回。
2. **优先用"改名 + 归档"代替转私有**：归档（Archive）保留 star 且变只读，适合"不想再维护"的场景。
3. **批量操作前先跑 `scripts/audit-visibility-changes.sh` 留基线**，操作后立即对比。
4. 任何自动化脚本都**不要**包含 `visibility=private`，或必须加交互确认。
5. 对外可见的旗舰仓（作品集、招聘用）单独列入白名单，转私有需两人复核。

## 复现方法

```bash
# 找出"改过元数据但没推代码"的仓（可见性变更的典型签名）
gh api "user/repos?per_page=100&affiliation=owner&visibility=all" --paginate \
  --jq '.[] | select(.private) | [.name, .pushed_at, .updated_at] | @tsv' \
| awk -F'\t' '{cmd="date -jf %Y-%m-%dT%H:%M:%SZ "$2" +%s 2>/dev/null"; cmd2="date -jf %Y-%m-%dT%H:%M:%SZ "$3" +%s 2>/dev/null"; cmd|getline a; close(cmd); cmd2|getline b; close(cmd2); if (b-a>43200) printf "%6.1fh  %s\n", (b-a)/3600, $1}'
```

（macOS 版；Linux 用 `date -d`。仓库内脚本已做跨平台处理。）
