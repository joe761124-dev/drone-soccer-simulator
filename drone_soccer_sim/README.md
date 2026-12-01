# FAI F9A 無人機足球與考照電玩模擬器 (Drone Soccer & License Simulator) — 專案完整規格與架構書

**法規與考照基準版本**：
1. **FAI Sporting Code Section 4 - Volume F9 Drone Sports (2026 Edition - Version 2, Effective 1st June 2026)**
2. **民航局 (CAA) 2kg 以下遙控無人機操作證照實作測驗標準**（定點起降與四面停懸、矩形航線飛行、水平八字圓周飛行）

**技術架構**：
- **前端主引擎**：單一 HTML 檔案 Web 3D 應用（[fai_f9a_drone_soccer_simulator.html](./fai_f9a_drone_soccer_simulator.html) / [src/index.html](./drone_soccer_sim/src/index.html)）
  - 3D 渲染：`Three.js r128` + `UnrealBloomPass` + 內建 `Canvas3DFallbackRenderer`（多重 WebGL 降級保護，離線與無 GPU 硬體加速環境皆可流暢執行）
  - 音效合成：`Web Audio API`（無刷馬達雙振盪器動態變頻、裁判哨音、倒數音效、撞網低頻聲與球殼碰撞聲）
  - 搖桿控制：`HTML5 Gamepad API`（支援 Radiomaster / OpenTX / EdgeTX / ELRS 航模遙控器、PS4/PS5/Xbox 手把與鍵盤回退）
  - 靜態樣式：預編譯內嵌 `Tailwind CSS`（100% 離線載入，無外部 CDN 阻塞）
- **多人連線伺服器**：Node.js 零外部相依 HTTP + WebSocket (RFC 6455) 伺服器（[server.js](./drone_soccer_sim/server.js)）+ 免後端 WebRTC P2P (`PeerJS`) 自動切換引擎

---

## 一、 極簡大標題電玩選單架構 (Clean Large-Title Arcade Menu Hierarchy)

採用現代電玩主機級 **「純淨 3D 背景 + 超大立體標題 + 膠囊型大字按鈕」** 設計，在選單畫面自動隱藏所有遊戲中 HUD 儀表板（`body.menu-open .ingame-hud-layer { display: none !important; }`），點擊選項後立即進入賽場並開始 **`5 ➔ 4 ➔ 3 ➔ 2 ➔ 1 ➔ 嗶！`** 倒數開局：

```mermaid
flowchart LR
    Title["起始畫面<br/>無人機足球模擬器<br/>[點 擊 開 始]"] --> Hub["主選單"]
    Hub --> SP["單 人 遊 戲"]
    Hub --> MP["多 人 遊 戲"]
    Hub --> CTRL["搖 桿 配 對"]
    Hub --> GARAGE["球 機 設 定"]
    Hub --> SETTINGS["遊 戲 設 定"]

    SP --> C["闖 關 模 式<br/>第一關：基本起降<br/>第二關：水平偏移<br/>第三關：移動降落<br/>第四關：高低穿越<br/>第五關：綜合巡航<br/>自 由 試 飛"]
    SP --> E["無人機考照練習<br/>四面停懸起降<br/>矩形航線飛行<br/>水平八字圓周<br/>定點懸停練習<br/>八字繞環練習"]
    SP --> S["個人穿環模式<br/>穿環射門訓練<br/>1 vs 1 限時罰球"]
    SP --> D["防守攔截模式<br/>簡 單 難 度<br/>基 礎 難 度<br/>困 難 難 度<br/>魔 王 難 度"]
```

---

## 二、 五大核心功能模組規格

### 1. 單人遊戲 (`#arcade-sub-single`)
點進「單人遊戲」後分為四大模式子選單，點選任一關卡標題即刻進入賽場並開始 `5-4-3-2-1 嗶！` 倒數：

1. **闖關模式 (`#arcade-sub-sp-campaign`)**：
   - **第一關：基本起降 (`CAMPAIGN_1`)**：起飛升空至 $1.8\text{m}$ 高度環穩定懸停 3 秒，再飛往中央綠色 `H` 停機坪平穩降落。
   - **第二關：水平偏移 (`CAMPAIGN_2`)**：依序飛往左、右、前、後 4 個偏移光柱信標各穩定停懸 2 秒，再返回中央 `H` 停機坪降落。
   - **第三關：移動降落 (`CAMPAIGN_3`)**：穿越 3 座空中導航環走廊，長途飛行至對岸藍色目的地 `H` 停機坪精準降落。
   - **第四關：高低穿越 (`CAMPAIGN_4`)**：結合油門升降與橫滾轉彎，連續穿越 6 座高低交錯的 S 型障礙環並降落終點停機坪。
   - **第五關：綜合巡航 (`CAMPAIGN_5`)**：90 秒內完成去程航點巡航、穿越敵方球門得分環、右翼折返基地懸停並降落 `H` 停機坪。
   - **自由試飛 (`FREE_FLIGHT`)**：無時間與路線限制的自由飛行練習場。
2. **無人機考照練習 (`#arcade-sub-sp-exam`)** — 模擬 2kg 以下無人機操作證照實作關卡（配備 3D `H` 起降坪、紅白考場角錐標竿與 3D 金色機頭指向箭頭）：
   - **四面停懸起降 (`EXAM_4HOVER`)**：於 `H` 起降坪起飛至 $1.6\text{m}$，依 3D 金色方向箭頭完成「機頭朝前 ➔ 朝左 ➔ 朝後 ➔ 朝右」各停懸 3 秒後垂直降落。
   - **矩形航線飛行 (`EXAM_RECT`)**：起飛至 $1.6\text{m}$ 基準高度，沿考場四個角標竿依序定高直線巡航並停懸確認，最後返回中央 `H` 起降坪降落。
   - **水平八字圓周 (`EXAM_FIG8`)**：圍繞左右兩座考場標竿完成標準水平 8 字圓周連續航點飛行，返回中央交叉點穩定後降落於 `H` 起降坪。
   - **定點懸停練習 (`DRILL_HOVER`)** / **八字繞環練習 (`DRILL_FIGURE8`)**。
3. **個人穿環模式 (`#arcade-sub-sp-striker`)**：
   - **穿環射門訓練 (`DRILL_SHOOTING`)**：練習攻擊手 (Striker) 正向穿過敵方球門得分，並在進球後迅速調頭飛回中線後方 ($X < 0$) 完成 Clear 解鎖，連續完成 3 次穿環得分。
   - **1 vs 1 限時罰球 (`PENALTY_SHOT`)**：限時 10 秒內突破藍隊 AI 守門員封堵完成穿環破門。
4. **防守攔截模式 (`#arcade-sub-sp-defender`)**：
   - 提供 **簡單難度 (`EASY` 45%)**、**基礎難度 (`BASIC` 75%)**、**困難難度 (`HARD` 105%)**、**魔王難度 (`BOSS` 135%)** 四種 AI 進攻強度，練習防守員門前卡位與實體撞擊擋球。

### 2. 多人遊戲 (`#arcade-sub-multi`)
- **跨電腦 6 人 3 vs 3 連線競賽**：
  - 支援 **第 1 ~ 6 組房間 (`ROOM-1` ~ `ROOM-6`)** 與自訂選手名稱。
  - 6 大席位一鍵入座：**紅隊前鋒 (`RED_0`)**、**紅隊防守 1 (`RED_1`)**、**紅隊防守 2 (`RED_2`)**、**藍隊前鋒 (`BLUE_0`)**、**藍隊防守 1 (`BLUE_1`)**、**藍隊防守 2 (`BLUE_2`)**，空位自動由 AI 補位代飛。
  - 雙模連線傳輸：在教室區網啟動 `啟動教室伺服器.bat` 時自動走低延遲 WebSocket (`/ws` 30Hz 狀態同步)；在 GitHub Pages / Netlify 等純靜態網頁環境自動切換為 WebRTC P2P 免後端連線。
- **單機 3 vs 3 比賽**：1 人操控紅隊前鋒，搭配 2 架 AI 防守隊友對戰藍隊 3 架 AI。

### 3. 搖桿配對 (`#arcade-sub-controller`)
- 即時顯示搖桿連線狀態與雙搖桿 2D 十字位置預覽。
- 一鍵切換 **美國手 (Mode 2 - 左油門)** 與 **日本手 (Mode 1 - 右油門)**。
- 提供 **搖桿歸零校正**（自動記錄各軸中立點偏移 Trim）與 **重新掃描搖桿**。

### 4. 球機設定 (`#arcade-sub-garage`)
- 左側完全鏤空，搭配 **`GARAGE_ORBIT` 3D 機庫 360° 環繞特寫鏡頭** 即時預覽球機外觀。
- 可自選並永久儲存（`localStorage` 記憶 + 多人連線同步）：
  - **球殼外框**：經典球籠 (`GEODESIC`)、競技碳纖籠 (`CARBON_PRO`)、裝甲蜂巢籠 (`HONEYCOMB`)、鑽石星芒籠 (`DIAMOND_X`)。
  - **球殼顏色**：標準紅藍隊色、黑金冠軍號、電光螢光綠、星際紫羅蘭、鈦銀匿蹤號、烈焰橘紅號。
  - **尾燈樣式**：雙環聚光尾燈 (`DUAL_RING`)、V 型光刃尾燈 (`CHEVRON_V`)、滿月光盾尾燈 (`SOLAR_SHIELD`)。
  - **防守 / 攻擊燈號顏色**：賽規自動、電光青藍、防守螢光綠、烈焰洋紅、皇家金黃、星際紫、極致純白。

### 5. 遊戲設定 (`#arcade-sub-settings`)
- **場地規格**：`40cm 大球場 (F9A-A: 14m × 7m × 5m)` / `20cm 小球場 (F9A-B: 6m × 3m × 3m)`。
- **操作視角**：場邊選手視角 (`PILOT_LOS`)、球機追尾視角 (`CHASE`)、第一人稱視角 (`FPV`)、導播廣角視角 (`BROADCAST`)。
- **飛行速度**：`25%` ~ `180%` 無段滑桿（遊戲中亦可用搖桿 `L1/R1` 或鍵盤 `[` / `]` 即時調速）。
- **定高輔助**：一鍵開啟 / 關閉定高輔助模式。
- **馬達音效**：一鍵開啟 / 靜音無刷馬達與裁判合成音效。
- **純淨賽場視覺**：已移除所有球門輔助線、地面攔截區地貼、球機垂直落地面雷射線、地面定位光圈與軌跡虛線，呈現最乾淨寫實的 3D 賽場畫面。

---

## 三、 FAI F9A (2026 Edition V2) 官方硬體與場地規格表 (`FAI_SPECS`)

| 規格項目 | Subclass F9A-A (40cm 組) | Subclass F9A-B (20cm 組) | 規則條文與實作細節 |
| :--- | :--- | :--- | :--- |
| **飛行區尺寸 ($A \times B \times H$)** | $14.0\text{ m} \times 7.0\text{ m} \times 5.0\text{ m}$ | $6.0\text{ m} \times 3.0\text{ m} \times 3.0\text{ m}$ | 長邊 ($A$) 嚴格為短邊 ($B$) 的 2 倍，五面非線性彈簧阻尼保護網。 |
| **起飛區 (Start Area)** | 底線中央，寬 $1.5\text{ m}$、長 $3.6\text{ m}$ | 底線中央，寬 $0.9\text{ m}$、長 $1.8\text{ m}$ | 開賽前所有球機靜止停放於此區地面。 |
| **球門環外徑 ($D_1$) / 內徑 ($D_2$)** | 外徑 $1.0\text{ m}$ / 內徑 $0.6\text{ m}$ | 外徑 $0.7\text{ m}$ / 內徑 $0.4\text{ m}$ | 厚度 $T$：F9A-A 為 $0.20\text{ m}$，F9A-B 為 $0.10\text{ m}$。 |
| **球門位置與高度** | 距底線向內 $1.5\text{ m}$，圓心高 **$2.3\text{ m}$** | 距底線向內 $1.0\text{ m}$，圓心高 **$2.2\text{ m}$** | 紅門位於左側 (`-X`)，藍門位於右側 (`+X`)。 |
| **球機直徑與最大總重** | 直徑 $0.40\text{ m}$、總重 $\le 1.2\text{ kg}$ | 直徑 $0.20\text{ m}$、總重 $\le 300\text{ g}$ | 純圓球體保護殼 + 速度比例真實碰撞翻滾物理。 |
| **電池與動力規格** | 4 馬達，最高 **6S**（滿電 $25.2\text{V}$） | 4 馬達，最高 **4S**（滿電 $16.8\text{V}$） | 內建大油門瞬間壓降 (Voltage Sag) 與電量緩慢衰減模型。 |

---

## 四、 檔案清單與啟動方式

| 檔案路徑 | 用途說明 |
| :--- | :--- |
| [fai_f9a_drone_soccer_simulator.html](./fai_f9a_drone_soccer_simulator.html) | 單一檔案完整版模擬器（可直接以 Chrome 開啟或部署至任何靜態網站） |
| [drone_soccer_sim/啟動教室伺服器.bat](./drone_soccer_sim/啟動教室伺服器.bat) | Windows 電腦教室一鍵啟動腳本（自動開啟 Port 8080 並優先以 Chrome 開啟遊戲） |
| [drone_soccer_sim/server.js](./drone_soccer_sim/server.js) | 零相依 Node.js HTTP 靜態伺服器 + 6 人 3v3 WebSocket 即時對戰同步伺服器 |
| [drone_soccer_sim/src/index.html](./drone_soccer_sim/src/index.html) | 教室伺服器與雲端部署主入口頁面（與主 HTML 完全同步） |
| [FAI_F9A_無人機足球模擬器_專案完整打包.md](./FAI_F9A_無人機足球模擬器_專案完整打包.md) | 包含專案規格書、啟動腳本、伺服器程式碼與完整前端 HTML 原始碼之單一 MD 封裝檔 |
