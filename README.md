# PIK Command Center · 三维底座

雅加达 **Pantai Indah Kapuk (PIK 1 / Golf Island / Riverwalk Island / PIK 2)** 的实时三维场景，
基于真实 OpenStreetMap 几何数据（建筑轮廓、道路、水系、海岸线、红树林/绿地），用 Three.js 渲染，
带连续的 24 小时日夜光照。用作指挥中心大屏的三维底图，业务图层通过 `window.PIK` 接口叠加。

范围：南纬 6.000°–6.135°，东经 106.640°–106.775°（约 15 km × 15 km），外围 60 km 为海岸线与干道背景。

## 运行

```bash
npm install
npm run dev        # http://localhost:5273
npm run build      # 产物在 dist/，纯静态，可放任意 Web 服务器（相对路径）
```

场景数据已生成在 `public/data/`。需要更新 OSM 数据时：

```bash
npm run data:fetch   # 从 Overpass 拉取原始数据到 raw/（已缓存的图层会跳过，删除对应文件即可重拉）
npm run data:build   # 生成 public/data/scene.json + scene.bin
```

## 操作

| 操作 | 说明 |
| --- | --- |
| 左键拖动 / 右键拖动 / 滚轮 | 平移 / 旋转俯仰 / 缩放（朝光标位置） |
| 底部时间条 | 拖动设置场景时间；「清晨/白天/黄昏/夜晚」一键切换 |
| 实时 / 流转 / 环绕 | 跟随雅加达当前时间 (WIB) / 150 秒走完 24 小时 / 镜头自动环绕 |
| `H` | 隐藏/显示界面（纯净底图） |

URL 参数：`?t=20.5`（场景时间）`&view=pik2`（overview / pik1 / golf / pik2 / coast / airport）
`&mode=cycle|live|orbit` `&clean=1`（无界面）`&dpr=1`（渲染倍率上限，4K 大屏建议 1）。

## 业务图层接口

```js
// 飞到某处（省略的字段保持当前值）
PIK.flyTo({ lon: 106.7405, lat: -6.1091, range: 1800, heading: 30, pitch: 35 }, 2.5);

// 时间：0–24 小时；或进入实时 / 流转模式
PIK.setTime(19.5, { animate: true });
PIK.setMode('live', true);

// 打点（带脉冲和标签），返回句柄
const m = PIK.addMarker(106.7505, -6.0933, { label: '事件 #1024', sub: 'By The Sea', color: '#ff6b5e' });
m.remove();

// 经纬度 <-> 场景坐标（米；+X 东，+Z 南，Y 向上），可直接往 PIK.scene 里加任何 Three.js 对象
const [x, z] = PIK.lonLatToWorld(106.6923, -6.0553);
const [lon, lat] = PIK.worldToLonLat(x, z);
PIK.scene.add(myMesh);          // PIK.THREE 即场景使用的 three 实例
PIK.layers.buildings.visible = false;   // ground / roads / buildings / trees / labels
```

地标与镜头预设在 `src/landmarks.js`，日夜调色在 `src/environment.js` 的 `KEYS`。

## 结构

```
tools/fetch-osm.mjs    Overpass 抓取（分块、多镜像重试）
tools/build-data.mjs   海岸线拼接成陆地面、面/线分类、建筑高度推断、打包二进制
src/environment.js     太阳/月亮/半球光、雾、程序化天空（云、星、日月）、共享 uniform
src/layers/ground.js   海面与内陆水体着色器、陆地与用地分色、远郊程序化城市灯光
src/layers/buildings.js 建筑拉伸（分块剔除）+ 程序化立面：白天玻璃、夜晚窗灯/商铺/楼冠
src/layers/roads.js    道路带状网格：车道线、车流、路灯光斑、跑道灯
src/layers/trees.js    红树林/公园/球场的实例化树冠
src/main.js            渲染管线（MSAA + Bloom + ACES）、相机、时间、标注、HUD、PIK 接口
```

## 数据说明

- 地图数据 © OpenStreetMap contributors，ODbL 许可，展示时需保留署名。
- OSM 中绝大多数建筑没有高度/层数标签：有标签的按标签，其余按建筑类型与占地面积**推断**
  （见 `build-data.mjs` 的 `heightOf`），因此天际线是示意性的，不是测绘成果。
  需要精确体量的重点楼宇可在数据构建时按名称覆盖，或直接往场景里加载 glTF 精模。
- 车流、窗灯、路灯为程序化效果，不代表实时数据。
