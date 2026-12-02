'use strict';

const $ = id => document.getElementById(id);

const controls = $('controls');
const stage = $('stage');
const canvas = $('canvas');
const ctx = canvas.getContext('2d');
const editor = $('textEditor');

// Промежуточный слой: ластик вырезает дырки в нём, а не в самом фото.
const layer = document.createElement('canvas');

const STAGE_PADDING = 24;
const HANDLE_SIZE = 10;   // экранные пиксели
const EDGE_GRIP = 8;      // экранные пиксели: насколько близко к границе её можно схватить
const MIN_DRAG = 5;       // экранные пиксели: область меньше считаем случайным кликом
const MAX_ZOOM = 16;
const ZOOM_STEP = 1.25;
const BLANK_SIZE = { width: 1000, height: 750 };
const TEXT_LINE = 1.25;   // высота строки в долях размера шрифта
const TEXT_GRIP = 6;      // экранные пиксели между текстом и рамкой его области

// Все координаты хранятся в пикселях исходного фото, поэтому экспорт идёт в полном размере.
// state не мутируется: каждое действие создаёт новый объект, а старый уходит в history.
//   area    - { x, y, w, h, holes }, holes: следы ластика в затемнении
//   strokes - следы ручки и ластика { points, size, color, erase, erasesText }
//             и надписи { text, lines, x, y, w, h, size, color } в порядке рисования;
//             lines - text, разбитый на строки по ширине области
//   crop    - { x, y, w, h } рамка итогового изображения; null - всё фото
let image = null;
let fileName = '';
let state = emptyState();
let history = [];
let unsaved = false;
let drag = null;          // { pointerId, before, start, update } во время рисования
let pan = null;           // { pointerId, clientX, clientY } во время перемещения по картинке
let typing = null;        // { before, original, item } пока надпись набирают в textarea
let spaceHeld = false;
let hover = null;         // { clientX, clientY } курсора над холстом

// scale - экранных пикселей на пиксель фото; x, y - левый верхний угол фото внутри stage.
// fit: вид вписан в окно и подстраивается под его размер.
let view = { scale: 1, x: 0, y: 0, fit: true };
let shownFrame = '';      // какая часть фото сейчас на экране: при её смене вид вписываем заново
let lastTool = 'focus';   // куда вернуться из «Обрезки» по Enter

function emptyState() {
  return { area: null, strokes: [], crop: null };
}

/* ---------- Загрузка и сохранение ---------- */

async function openFile(file) {
  finishText();
  if (unsaved && !confirm('Открыть новую картинку? Несохранённые правки пропадут.')) return;

  const url = URL.createObjectURL(file);
  const next = new Image();
  next.src = url;
  try {
    await next.decode();
    if (!next.naturalWidth || !next.naturalHeight) throw new Error('empty image');
  } catch {
    showMessage('Не удалось открыть файл. Подойдут JPG, PNG, WebP или GIF.', true);
    return;
  } finally {
    URL.revokeObjectURL(url);
  }

  closeEditor();
  image = next;
  fileName = file.name.replace(/\.[^.]+$/, '') || 'image';
  state = emptyState();
  history = [];
  unsaved = false;
  drag = null;
  pan = null;
  hover = null;
  showMessage('');
  $('help').close();
  $('empty').hidden = true;
  canvas.hidden = false;

  // Зум и положение остаются от прошлой картинки: запоминаем кадр, чтобы refresh не вписал её заново.
  shownFrame = JSON.stringify(visibleFrame());
  if (!view.fit) view.scale = clamp(view.scale, minScale(), MAX_ZOOM);
  resizeCanvas();
  refresh();
}

// Пустой холст - это обычная белая картинка, дальше с ней всё работает как с открытым файлом.
async function openBlank() {
  const blank = Object.assign(document.createElement('canvas'), BLANK_SIZE);
  const blankCtx = blank.getContext('2d');
  blankCtx.fillStyle = '#fff';
  blankCtx.fillRect(0, 0, blank.width, blank.height);
  const blob = await new Promise(resolve => blank.toBlob(resolve, 'image/png'));
  await openFile(new File([blob], 'холст.png', { type: 'image/png' }));
}

function openFrom(dataTransfer, emptyMessage) {
  const file = [...dataTransfer.files].find(f => f.type.startsWith('image/'));
  if (file) openFile(file);
  else showMessage(emptyMessage, true);
}

function renderPng() {
  finishText();
  const { x, y, w, h } = currentCrop();
  const output = document.createElement('canvas');
  output.width = w;
  output.height = h;
  const target = output.getContext('2d');
  target.translate(-x, -y);
  paint(target);
  return new Promise((resolve, reject) => output.toBlob(
    blob => blob ? resolve(blob) : reject(new Error('toBlob failed')), 'image/png'));
}

async function savePng() {
  try {
    const link = document.createElement('a');
    link.href = URL.createObjectURL(await renderPng());
    link.download = `${fileName}-акцент.png`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 10_000);
    unsaved = false;
  } catch {
    showMessage('Не удалось сохранить: возможно, картинка слишком большая.', true);
  }
}

async function copyPng() {
  try {
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': renderPng() })]);
    unsaved = false;
    showMessage('Скопировано');
  } catch {
    showMessage('Браузер не дал скопировать. Попробуйте «Скачать PNG».', true);
  }
}

let messageTimer = 0;
function showMessage(text, isError = false) {
  clearTimeout(messageTimer);
  $('message').textContent = text;
  $('message').hidden = !text;
  $('message').classList.toggle('error', isError);
  if (text) messageTimer = setTimeout(showMessage, isError ? 6000 : 2000, '');
}

/* ---------- Отрисовка ---------- */

// Рисует фото со всеми правками и на экран, и в файл.
// Масштаб и сдвиг задаёт вызывающий через transform у target.
function paint(target) {
  const w = image.naturalWidth;
  const h = image.naturalHeight;

  target.save();
  target.beginPath();
  target.rect(0, 0, w, h);
  target.clip();   // линии не должны вылезать за край фото
  target.imageSmoothingQuality = 'high';
  target.drawImage(image, 0, 0, w, h);

  if (state.area) {
    paintLayer(target, dimming => {
      dimming.beginPath();
      dimming.rect(0, 0, w, h);
      addAreaPath(dimming, state.area);
      dimming.fillStyle = `rgb(0 0 0 / ${controls.elements.dim.value}%)`;
      dimming.fill('evenodd');
      for (const hole of state.area.holes) paintStroke(dimming, hole);
    });
  }

  paintMarks(target, state.strokes);
  target.restore();
}

// Ластик может не трогать надписи, поэтому линии и надписи лежат на разных слоях.
// Новый слой начинается там, где одни сменяют другие: так сохраняется порядок рисования.
function paintMarks(target, marks) {
  let start = marks.findIndex(mark => !mark.erase);
  while (start !== -1) {
    const ofText = isText(marks[start]);
    const next = marks.findIndex((mark, i) => i > start && !mark.erase && isText(mark) !== ofText);
    const end = next === -1 ? marks.length : next;

    paintLayer(target, drawing => {
      marks.forEach((mark, i) => {
        if (i < start) return;
        if (mark.erase) {
          // Поздние следы ластика действуют и на этот слой.
          if (!ofText || mark.erasesText) paintStroke(drawing, mark);
        } else if (i < end) {
          (ofText ? paintText : paintStroke)(drawing, mark);
        }
      });
    });
    start = next;
  }
}

function paintLayer(target, draw) {
  layer.width = target.canvas.width;   // заодно очищает слой
  layer.height = target.canvas.height;
  const layerCtx = layer.getContext('2d');
  layerCtx.setTransform(target.getTransform());
  draw(layerCtx);

  target.save();
  target.resetTransform();
  target.drawImage(layer, 0, 0);
  target.restore();
}

function addAreaPath(target, { x, y, w, h }) {
  if (controls.elements.shape.value === 'ellipse') {
    target.moveTo(x + w, y + h / 2);
    target.ellipse(x + w / 2, y + h / 2, w / 2, h / 2, 0, 0, Math.PI * 2);
  } else {
    target.rect(x, y, w, h);
  }
}

function paintStroke(target, { points, size, color, erase }) {
  const first = points[0];
  const last = points[points.length - 1];

  target.save();
  if (erase) target.globalCompositeOperation = 'destination-out';
  target.fillStyle = target.strokeStyle = color;
  target.lineWidth = size;
  target.lineCap = target.lineJoin = 'round';

  // Кружок в начале нужен, чтобы одиночный клик ставил точку.
  target.beginPath();
  target.arc(first.x, first.y, size / 2, 0, Math.PI * 2);
  target.fill();

  // Кривые через середины отрезков сглаживают линию от руки.
  target.beginPath();
  target.moveTo(first.x, first.y);
  for (let i = 1; i < points.length - 1; i++) {
    const a = points[i];
    const b = points[i + 1];
    target.quadraticCurveTo(a.x, a.y, (a.x + b.x) / 2, (a.y + b.y) / 2);
  }
  target.lineTo(last.x, last.y);
  target.stroke();
  target.restore();
}

// Строки стоят так же, как в textarea: буквы по центру строки высотой size * TEXT_LINE.
function paintText(target, { lines, x, y, size, color }) {
  target.save();
  setFont(target, size);
  target.fillStyle = color;
  const { fontBoundingBoxAscent: ascent, fontBoundingBoxDescent: descent } = target.measureText('x');
  const lineHeight = size * TEXT_LINE;
  const baseline = y + (lineHeight + ascent - descent) / 2;
  lines.forEach((line, i) => target.fillText(line, x, baseline + i * lineHeight));
  target.restore();
}

const fontOf = size => `600 ${size}px system-ui, "Segoe UI", sans-serif`;

function setFont(target, size) {
  target.font = fontOf(size);
  target.textRendering = 'geometricPrecision';   // иначе ширина букв зависит от масштаба
}

// Рамки и кружок кисти: видны только на экране, в файл не попадают.
function paintGuides() {
  const px = screenPixel();
  const shown = visibleFrame();

  ctx.lineWidth = px;
  ctx.strokeStyle = themeColor('--photo-edge');
  ctx.strokeRect(shown.x - px / 2, shown.y - px / 2, shown.w + px, shown.h + px);

  if (tool() === 'crop') {
    const crop = currentCrop();

    // Пока рамку настраивают, всё за ней бледнеет. С другим инструментом оно скрыто совсем.
    ctx.fillStyle = themeColor('--veil');
    ctx.beginPath();
    ctx.rect(shown.x, shown.y, shown.w, shown.h);
    ctx.rect(crop.x, crop.y, crop.w, crop.h);
    ctx.fill('evenodd');

    ctx.lineWidth = 2 * px;
    ctx.strokeStyle = '#1f5fd6';
    ctx.strokeRect(crop.x, crop.y, crop.w, crop.h);
    paintHandles(crop);
    $('cropSize').textContent = `${crop.w} × ${crop.h}`;
  }

  if (tool() === 'focus' && state.area) {
    ctx.lineWidth = 1.5 * px;
    ctx.strokeStyle = '#fff';
    ctx.setLineDash([6 * px, 4 * px]);
    ctx.beginPath();
    addAreaPath(ctx, state.area);
    ctx.stroke();
    ctx.setLineDash([]);
    if (controls.elements.shape.value === 'ellipse') {
      // Границы овала - это прямоугольник вокруг него: показываем, за что тянуть.
      ctx.lineWidth = px;
      ctx.strokeStyle = 'rgb(255 255 255 / 45%)';
      ctx.strokeRect(state.area.x, state.area.y, state.area.w, state.area.h);
    }
    paintHandles(state.area);
  }

  if (tool() === 'text' && (typing || !(pan || spaceHeld))) {
    const text = activeText();
    if (text) {
      const box = textFrame(text);
      for (const [color, dash] of [['#fff', []], ['#1f5fd6', [5 * px, 4 * px]]]) {
        ctx.lineWidth = 1.5 * px;
        ctx.strokeStyle = color;
        ctx.setLineDash(dash);
        ctx.strokeRect(box.x, box.y, box.w, box.h);
      }
      ctx.setLineDash([]);
      paintHandles(box);
    }
  }

  if (isPaintTool() && hover && !pan && !spaceHeld) {
    const { x, y } = toImagePoint(hover);
    const radius = brushSize(brushInput().name) / 2;
    for (const [color, offset] of [['#000', 0], ['#fff', 1.5 * px]]) {
      ctx.lineWidth = 1.5 * px;
      ctx.strokeStyle = color;
      ctx.beginPath();
      ctx.arc(x, y, Math.max(radius - offset, 0), 0, Math.PI * 2);
      ctx.stroke();
    }
  }
}

function paintHandles(box) {
  const px = screenPixel();
  const side = HANDLE_SIZE * px;
  ctx.lineWidth = 1.5 * px;
  ctx.fillStyle = '#fff';
  ctx.strokeStyle = '#1f5fd6';
  for (const { point } of handles(box)) {
    ctx.beginPath();
    ctx.rect(point.x - side / 2, point.y - side / 2, side, side);
    ctx.fill();
    ctx.stroke();
  }
}

let frame = 0;
function redraw() {
  if (!image || frame) return;
  frame = requestAnimationFrame(() => {
    frame = 0;
    ctx.resetTransform();
    ctx.clearRect(0, 0, canvas.width, canvas.height);

    // Сдвиг округляем до физических пикселей, иначе при 100% картинка мылится.
    const dpr = devicePixelRatio;
    const scale = view.scale * dpr;
    ctx.setTransform(scale, 0, 0, scale, Math.round(view.x * dpr), Math.round(view.y * dpr));

    const shown = visibleFrame();
    ctx.save();
    ctx.beginPath();
    ctx.rect(shown.x, shown.y, shown.w, shown.h);
    ctx.clip();
    paint(ctx);
    ctx.restore();
    paintGuides();
    if (typing) placeEditor();
  });
}

/* ---------- Масштаб и положение вида ---------- */

// Целую картинку не растягиваем больше 100%, а вырезанную рамкой часть - на весь экран.
function fitScale() {
  const { w, h } = visibleFrame();
  const isCropped = state.crop !== null && tool() !== 'crop';
  return Math.max(0.01, Math.min(
    (stage.clientWidth - STAGE_PADDING * 2) / w,
    (stage.clientHeight - STAGE_PADDING * 2) / h,
    isCropped ? MAX_ZOOM : 1));
}

// От растянутой картинки тоже должно быть можно отдалиться до 100% и дальше.
const minScale = () => Math.min(fitScale(), 1) / 4;

function setView({ scale, x, y, fit = false }) {
  const shown = visibleFrame();
  const left = shown.x * scale;
  const top = shown.y * scale;
  view = {
    scale,
    x: placeAxis(x + left, shown.w * scale, stage.clientWidth) - left,
    y: placeAxis(y + top, shown.h * scale, stage.clientHeight) - top,
    fit,
  };
  $('zoomLevel').textContent = `${Math.round(scale * 100)}%`;
  updateCursor();
  redraw();
}

// Если видимая часть помещается, она по центру; если нет, её нельзя утащить за край окна.
function placeAxis(offset, size, available) {
  if (size <= available - STAGE_PADDING * 2) return (available - size) / 2;
  return clamp(offset, available - size - STAGE_PADDING, STAGE_PADDING);
}

function fitView() {
  setView({ scale: fitScale(), x: 0, y: 0, fit: true });
}

// Точка под anchor остаётся на месте; по умолчанию это центр окна.
function zoomTo(scale, anchor = { x: stage.clientWidth / 2, y: stage.clientHeight / 2 }) {
  const next = clamp(scale, minScale(), MAX_ZOOM);
  const ratio = next / view.scale;
  setView({
    scale: next,
    x: anchor.x - (anchor.x - view.x) * ratio,
    y: anchor.y - (anchor.y - view.y) * ratio,
  });
}

const zoomIn = () => zoomTo(view.scale * ZOOM_STEP);
const zoomOut = () => zoomTo(view.scale / ZOOM_STEP);

function resizeCanvas() {
  // В узком окне CSS прячет редактор, и размеры stage становятся нулевыми.
  if (!image || !stage.clientWidth || !stage.clientHeight) return;
  canvas.width = Math.round(stage.clientWidth * devicePixelRatio);
  canvas.height = Math.round(stage.clientHeight * devicePixelRatio);
  if (view.fit) fitView();
  else setView(view);
  updateCoach();   // кнопки могли сдвинуться вместе с окном
}

/* ---------- Геометрия ---------- */

const clamp = (value, min, max) => Math.min(Math.max(value, min), max);
const distance = (a, b) => Math.hypot(b.x - a.x, b.y - a.y);
const tool = () => controls.elements.tool.value;

// Сколько пикселей фото приходится на один экранный пиксель.
const screenPixel = () => 1 / view.scale;

// Ползунки заданы в экранных пикселях вписанной в окно картинки.
// От зума толщина не зависит, чтобы линии были одинаковыми.
const brushSize = name => controls.elements[name].value / fitScale();

function toImagePoint(event) {
  const box = canvas.getBoundingClientRect();
  return {
    x: (event.clientX - box.left - view.x) / view.scale,
    y: (event.clientY - box.top - view.y) / view.scale,
  };
}

function clampToFrame(p) {
  const { x, y, w, h } = visibleFrame();
  return { x: clamp(p.x, x, x + w), y: clamp(p.y, y, y + h) };
}

function boxBetween(a, b) {
  return {
    x: Math.min(a.x, b.x),
    y: Math.min(a.y, b.y),
    w: Math.abs(a.x - b.x),
    h: Math.abs(a.y - b.y),
  };
}

const fullFrame = () => ({ x: 0, y: 0, w: image.naturalWidth, h: image.naturalHeight });
const currentCrop = () => state.crop ?? fullFrame();

// Часть фото на экране: «Обрезке» нужно всё фото, остальным инструментам только итоговое изображение.
const visibleFrame = () => tool() === 'crop' ? fullFrame() : currentCrop();

// Ползунок размера, который крутит колесо; у остальных инструментов его нет.
const brushInputs = {
  pen: controls.elements.penSize,
  text: controls.elements.textSize,
  eraser: controls.elements.eraserSize,
};
const brushInput = () => brushInputs[tool()];

// Пробел временно включает «Руку» поверх любого инструмента.
const isHandActive = () => spaceHeld || tool() === 'hand';

const isBoxTool = () => tool() === 'focus' || tool() === 'crop';
const isPaintTool = () => tool() === 'pen' || tool() === 'eraser';

// Рамка, которую правит текущий инструмент.
function activeBox() {
  if (tool() === 'crop') return currentCrop();
  return tool() === 'focus' ? state.area : null;
}

// Восемь ручек: углы тянут обе стороны, середины сторон только одну.
// Порядок важен для handleAt: сначала четыре угла, потом верх, низ, лево, право.
function handles({ x, y, w, h }) {
  const right = x + w;
  const bottom = y + h;
  const midX = x + w / 2;
  const midY = y + h / 2;
  const handle = (px, py, cursor, resize) => ({ point: { x: px, y: py }, cursor, resize });
  return [
    handle(x, y, 'nwse-resize', p => boxBetween({ x: right, y: bottom }, p)),
    handle(right, y, 'nesw-resize', p => boxBetween({ x, y: bottom }, p)),
    handle(x, bottom, 'nesw-resize', p => boxBetween({ x: right, y }, p)),
    handle(right, bottom, 'nwse-resize', p => boxBetween({ x, y }, p)),
    handle(midX, y, 'ns-resize', p => boxBetween({ x, y: bottom }, { x: right, y: p.y })),
    handle(midX, bottom, 'ns-resize', p => boxBetween({ x, y }, { x: right, y: p.y })),
    handle(x, midY, 'ew-resize', p => boxBetween({ x: right, y }, { x: p.x, y: bottom })),
    handle(right, midY, 'ew-resize', p => boxBetween({ x, y }, { x: p.x, y: bottom })),
  ];
}

function handleAt(box, p) {
  if (!box) return null;
  const px = screenPixel();
  const all = handles(box);
  const exact = all.find(({ point }) => distance(point, p) <= HANDLE_SIZE * 1.2 * px);
  if (exact) return exact;

  // Границу можно тянуть за любое место. У маленькой рамки зона захвата уже,
  // чтобы внутри осталось за что её двигать.
  const [top, bottom, left, right] = all.slice(4);
  const gripX = Math.min(EDGE_GRIP * px, box.w / 4);
  const gripY = Math.min(EDGE_GRIP * px, box.h / 4);
  if (p.x >= box.x && p.x <= box.x + box.w) {
    if (Math.abs(p.y - top.point.y) <= gripY) return top;
    if (Math.abs(p.y - bottom.point.y) <= gripY) return bottom;
  }
  if (p.y >= box.y && p.y <= box.y + box.h) {
    if (Math.abs(p.x - left.point.x) <= gripX) return left;
    if (Math.abs(p.x - right.point.x) <= gripX) return right;
  }
  return null;
}

const contains = (box, p) =>
  p.x >= box.x && p.x <= box.x + box.w && p.y >= box.y && p.y <= box.y + box.h;

const grow = ({ x, y, w, h }, by) => ({ x: x - by, y: y - by, w: w + by * 2, h: h + by * 2 });

// Если рамка накрыла всё видимое, то внутри неё рисуем новую, а не двигаем эту.
function canMove(box, p) {
  if (!box || !contains(box, p)) return false;
  const { x, y, w, h } = visibleFrame();
  return !(contains(box, { x, y }) && contains(box, { x: x + w, y: y + h }));
}

/* ---------- Инструменты ---------- */

// Каждый инструмент по точке нажатия возвращает функцию: текущая точка -> новое состояние.

function startPen(start, before) {
  const stroke = { points: [], size: brushSize('penSize'), color: controls.elements.penColor.value };
  return p => {
    stroke.points.push(p);
    return { ...before, strokes: [...before.strokes, stroke] };
  };
}

function startEraser(start, before) {
  const { area, strokes } = before;
  const erasesText = controls.elements.eraseText.checked;
  const erasesDim = area && controls.elements.eraseDim.checked;
  const erasesMarks = strokes.some(mark => !mark.erase && (erasesText || !isText(mark)));
  if (!erasesMarks && !erasesDim) return () => before;   // стирать нечего

  const stroke = { points: [], size: brushSize('eraserSize'), color: '#000', erase: true, erasesText };

  return p => {
    stroke.points.push(p);
    return {
      ...before,
      area: erasesDim ? { ...area, holes: [...area.holes, stroke] } : area,
      strokes: erasesMarks ? [...strokes, stroke] : strokes,
    };
  };
}

function startText(start, before) {
  if (typing) {   // сюда попадают только с ручки открытой области
    const resize = resizeText(start, typing.item);
    return p => {
      typing.item = resize(p);
      return before;
    };
  }

  const text = textAt(start);
  if (!text) {
    const draw = drawBox(start);
    const style = { text: '', size: brushSize('textSize'), color: controls.elements.textColor.value };
    return p => ({ ...before, strokes: [...before.strokes, layoutText({ ...style, ...insideFrame(draw(p)) })] });
  }

  // Надпись уходит наверх стопки, иначе её съели бы старые следы ластика на новом месте.
  const others = before.strokes.filter(mark => mark !== text);
  const change = resizeText(start, text) ?? moveText(start, text);
  return p => ({ ...before, strokes: [...others, change(p)] });
}

function moveText(start, text) {
  return p => {
    const { x, y } = clampToFrame(p);   // чтобы надпись нельзя было потерять за краем
    return { ...text, x: text.x + x - start.x, y: text.y + y - start.y };
  };
}

// null - попали мимо ручек.
function resizeText(start, text) {
  const handle = handleAt(textFrame(text), start);
  if (!handle) return null;
  const resize = resizeBox(start, handle);
  // Боковые ручки не трогают высоту: она могла вырасти под текст, а после расширения снова не нужна.
  const keepsHeight = handle.cursor === 'ew-resize';
  return p => {
    const area = insideFrame(resize(p));
    return layoutText({ ...text, ...area, h: keepsHeight ? text.h : area.h });
  };
}

// Правка готовой рамки: тянем за ручку или двигаем целиком. null - попали мимо.
function editBox(start, box) {
  const handle = handleAt(box, start);
  if (handle) return resizeBox(start, handle);
  if (!canMove(box, start)) return null;
  return p => ({
    x: clamp(box.x + p.x - start.x, 0, image.naturalWidth - box.w),
    y: clamp(box.y + p.y - start.y, 0, image.naturalHeight - box.h),
    w: box.w,
    h: box.h,
  });
}

function resizeBox(start, handle) {
  // Сохраняем отступ курсора от границы, чтобы она не прыгала в момент захвата.
  const dx = handle.point.x - start.x;
  const dy = handle.point.y - start.y;
  return p => handle.resize(clampToFrame({ x: p.x + dx, y: p.y + dy }));
}

function drawBox(start) {
  const from = clampToFrame(start);
  return p => boxBetween(from, clampToFrame(p));
}

function startFocus(start, before) {
  const edit = editBox(start, before.area);
  const update = edit ?? drawBox(start);
  const holes = edit ? before.area.holes : [];
  return p => ({ ...before, area: { ...update(p), holes } });
}

function startCrop(start, before) {
  const update = editBox(start, currentCrop()) ?? drawBox(start);
  return p => ({ ...before, crop: snapToPixels(update(p)) });
}

// Без округления края итогового изображения получались бы полупрозрачными.
function snapToPixels({ x, y, w, h }) {
  const left = Math.round(x);
  const top = Math.round(y);
  return { x: left, y: top, w: Math.round(x + w) - left, h: Math.round(y + h) - top };
}

const tools = { focus: startFocus, crop: startCrop, pen: startPen, text: startText, eraser: startEraser };

function isVisible({ points, size }) {
  const { x, y, w, h } = visibleFrame();
  const xs = points.map(p => p.x);
  const ys = points.map(p => p.y);
  const r = size / 2;
  return Math.max(...xs) > x - r && Math.min(...xs) < x + w + r
    && Math.max(...ys) > y - r && Math.min(...ys) < y + h + r;
}

// Случайный клик не должен менять рамки, а линия мимо фото попадать в историю.
function isAccidental(before, start, end) {
  if (isPaintTool()) {
    const onlyDim = state.strokes === before.strokes;   // ластик тронул одно затемнение
    return !isVisible(onlyDim ? state.area.holes.at(-1) : state.strokes.at(-1));
  }
  const min = MIN_DRAG * screenPixel();
  if (distance(start, end) < min) return true;
  if (tool() === 'text') {
    const { text, w, size } = state.strokes.at(-1);
    return !text && w <= size;   // в новой области не поместится и буква
  }
  const box = activeBox();
  return box.w < min || box.h < min;
}

function commit(before) {
  history.push(before);
  unsaved = true;
  refresh();
}

// Если выбрасывать нечего, возвращается то же состояние.
function filterMarks(s, keep) {
  const strokes = s.strokes.filter(keep);
  if (strokes.length === s.strokes.length) return s;
  // Без линий и надписей следам ластика стирать нечего.
  return { ...s, strokes: strokes.some(mark => !mark.erase) ? strokes : [] };
}

// Сброс всего, что сделано инструментом. Если сбрасывать нечего, возвращается то же состояние.
const toolResets = {
  focus: s => s.area ? { ...s, area: null } : s,
  crop: s => s.crop ? { ...s, crop: null } : s,
  pen: s => filterMarks(s, mark => mark.erase || isText(mark)),
  text: s => filterMarks(s, mark => !isText(mark)),
  eraser: s => {
    const next = filterMarks(s, mark => !mark.erase);
    return s.area?.holes.length ? { ...next, area: { ...s.area, holes: [] } } : next;
  },
};

function resetTool(name) {
  const before = state;
  state = toolResets[name](before);
  if (state !== before) commit(before);
}

function cancelDrag() {
  state = drag.before;
  drag = null;
  refresh();
}

function undo() {
  if (typing) {
    cancelText();
    return;
  }
  if (drag || !history.length) return;
  state = history.pop();
  unsaved = history.length > 0;
  refresh();
}

function refresh() {
  for (const options of document.querySelectorAll('.options')) {
    options.hidden = options.dataset.for !== tool();
  }
  $('undo').disabled = !history.length;
  for (const id of ['copy', 'save', 'zoomOut', 'zoomLevel', 'zoomIn', 'zoomFit']) {
    $(id).disabled = !image;
  }
  $('clearArea').disabled = !state.area;
  $('clearCrop').disabled = !state.crop;
  if (tool() !== 'crop') lastTool = tool();
  if (image) {
    const frameKey = JSON.stringify(visibleFrame());
    if (frameKey !== shownFrame) {
      shownFrame = frameKey;
      fitView();
    }
  }
  saveSettings();
  updateCoach();
  updateCursor();
  redraw();
}

function updateCursor() {
  let cursor = 'crosshair';
  if (pan) {
    cursor = 'grabbing';
  } else if (isHandActive()) {
    cursor = 'grab';
  } else if (tool() === 'eraser') {
    cursor = 'none';
  } else if (tool() === 'text') {
    if (image && hover) {
      const p = toImagePoint(hover);
      const open = typing && handleAt(textFrame(typing.item), p);
      const text = textAt(p);
      cursor = (open || (text && handleAt(textFrame(text), p)))?.cursor ?? (text ? 'move' : 'crosshair');
    }
  } else if (image && hover) {
    const p = toImagePoint(hover);
    const box = activeBox();
    cursor = handleAt(box, p)?.cursor ?? (canMove(box, p) ? 'move' : 'crosshair');
  }
  canvas.style.cursor = cursor;
}

/* ---------- Надписи ---------- */

const isText = mark => 'text' in mark;

// Область растёт вниз, если текст в неё не поместился.
const textBox = ({ lines, x, y, w, h, size }) => ({ x, y, w, h: Math.max(h, lines.length * size * TEXT_LINE) });

// Рамка стоит снаружи текста, чтобы её ручки не оказались под textarea.
const textFrame = text => grow(textBox(text), TEXT_GRIP * screenPixel());
const insideFrame = box => grow(box, -TEXT_GRIP * screenPixel());

// Надпись, вокруг которой сейчас рамка: набираемая, перетаскиваемая или под курсором.
function activeText() {
  if (typing) return typing.item;
  if (drag && state !== drag.before) return state.strokes.at(-1);
  return hover && textAt(toImagePoint(hover));
}

// Верхняя надпись под точкой, которую можно править или двигать.
function textAt(p) {
  if (!contains(visibleFrame(), p)) return undefined;
  const grip = EDGE_GRIP * screenPixel();
  return state.strokes.findLast((mark, i) =>
    isText(mark) && contains(grow(textFrame(mark), grip), p) && !isErased(mark, i));
}

// Надпись, по буквам которой прошёлся ластик, становится обычным рисунком.
// Иначе клик по пустому месту открывал бы полностью стёртый текст.
function isErased(text, index) {
  const lines = lineBoxes(text);
  return state.strokes.slice(index + 1).some(({ erasesText, points, size }) =>
    erasesText && lines.some(line =>
      points.some((p, i) => segmentCrosses(grow(line, size / 2), points[i - 1] ?? p, p))));
}

function lineBoxes({ lines, x, y, size }) {
  const h = size * TEXT_LINE;
  ctx.save();
  setFont(ctx, size);
  const boxes = lines.map((line, i) => ({ x, y: y + i * h, w: ctx.measureText(line).width, h }));
  ctx.restore();
  return boxes;
}

// Разбивает текст на строки. Переносы считает сам браузер в невидимом двойнике textarea:
// свой алгоритм расходился бы с ним на дефисах, тире и длинных словах.
function layoutText(item) {
  const next = { ...item, w: Math.max(item.w, item.size) };
  if (!stage.clientWidth) return next;   // узкое окно: редактор скрыт, мерить нечем
  Object.assign($('textMirror').style, textStyle(next));
  return { ...next, lines: next.text.split('\n').flatMap(wrapParagraph) };
}

function wrapParagraph(text) {
  if (!text) return [''];
  const mirror = $('textMirror');
  mirror.textContent = text;
  const range = document.createRange();
  const lineHeight = parseFloat(mirror.style.fontSize) * TEXT_LINE;

  const starts = [0];
  let top = null;
  let index = 0;
  for (const char of text) {
    range.setStart(mirror.firstChild, index);
    range.setEnd(mirror.firstChild, index + char.length);
    // На стыке строк бывают лишние пустые прямоугольники, а у пробелов в конце строки нет ширины.
    const rect = [...range.getClientRects()].find(({ width }) => width > 0);
    if (rect) {
      top ??= rect.top;
      if (rect.top - top > lineHeight / 2) {
        starts.push(index);
        top = rect.top;
      }
    }
    index += char.length;
  }
  return starts.map((start, i) => text.slice(start, starts[i + 1]));
}

// Общий стиль textarea и её двойника.
const textStyle = ({ w, size }) => ({
  width: `${w * view.scale}px`,
  font: fontOf(size * view.scale),
  lineHeight: TEXT_LINE,   // после font: он сбрасывает высоту строки
});

// Отсекаем отрезок сторонами рамки (алгоритм Лянга-Барски): если что-то осталось, он её задевает.
function segmentCrosses({ x, y, w, h }, a, b) {
  let from = 0;
  let to = 1;
  const sides = [
    [a.x - b.x, a.x - x],
    [b.x - a.x, x + w - a.x],
    [a.y - b.y, a.y - y],
    [b.y - a.y, y + h - a.y],
  ];
  for (const [step, room] of sides) {
    if (step < 0) from = Math.max(from, room / step);
    else if (step > 0) to = Math.min(to, room / step);
    else if (room < 0) return false;
  }
  return from <= to;
}

// original - готовая надпись, которую правят; у новой его нет.
function openEditor(item, original = null) {
  typing = { before: state, original, item };
  if (original) {
    state = filterMarks(state, mark => mark !== original);   // вместо неё на экране textarea
    controls.elements.textColor.value = original.color;
    controls.elements.textSize.value = original.size * fitScale();
  }
  editor.value = item.text;
  editor.hidden = false;
  placeEditor();
  editor.focus({ preventScroll: true });
  refresh();
}

function placeEditor() {
  const { x, y, h } = textBox(typing.item);
  Object.assign(editor.style, textStyle(typing.item), {
    left: `${view.x + x * view.scale}px`,
    top: `${view.y + y * view.scale}px`,
    height: `${h * view.scale}px`,
    color: typing.item.color,
  });
}

// Цвет и размер меняются прямо во время набора.
function restyleText(inputName) {
  if (!typing) return;
  if (inputName === 'textSize') typing.item = layoutText({ ...typing.item, size: brushSize('textSize') });
  if (inputName === 'textColor') typing.item = { ...typing.item, color: controls.elements.textColor.value };
}

function closeEditor() {
  if (typing) drag = null;   // вдруг область ещё тянут за ручку
  typing = null;
  editor.hidden = true;
}

function cancelText() {
  state = typing.before;
  closeEditor();
  refresh();
}

// Пустая надпись исчезает, а нетронутая не попадает в историю.
function finishText() {
  if (!typing) return;
  const { before, original, item } = typing;
  const next = layoutText({ ...item, text: item.text.trimEnd() });
  const isSame = original
    && ['text', 'x', 'y', 'w', 'h', 'size', 'color'].every(key => next[key] === original[key]);
  closeEditor();

  if (isSame) state = before;
  else if (next.text) state = { ...state, strokes: [...state.strokes, next] };

  if (state === before) refresh();
  else commit(before);
}

function deleteTextUnderCursor() {
  const text = hover && textAt(toImagePoint(hover));
  if (!text) return;
  const before = state;
  state = filterMarks(before, mark => mark !== text);
  commit(before);
}

/* ---------- Настройки ---------- */

// Инструмент и его параметры переживают перезагрузку. Имена совпадают с name полей формы.
const SETTINGS_KEY = 'settings';
const settingNames = [
  'tool', 'shape', 'dim', 'penColor', 'penSize', 'textColor', 'textSize', 'eraserSize', 'eraseDim', 'eraseText',
];

function loadSettings() {
  try {
    const saved = JSON.parse(localStorage.getItem(SETTINGS_KEY)) ?? {};
    for (const name of settingNames) {
      if (!(name in saved)) continue;
      const field = controls.elements[name];
      if (field.type === 'checkbox') field.checked = saved[name];
      else field.value = saved[name];
    }
  } catch {
    // Хранилище недоступно или в нём мусор: остаются значения из разметки.
  }
}

function saveSettings() {
  const settings = Object.fromEntries(settingNames.map(name => {
    const field = controls.elements[name];
    return [name, field.type === 'checkbox' ? field.checked : field.value];
  }));
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    // Без хранилища настройки действуют до перезагрузки.
  }
}

const VIEW_KEY = 'view';

function loadView() {
  try {
    const { scale, x, y, fit } = JSON.parse(localStorage.getItem(VIEW_KEY));
    if ([scale, x, y].every(Number.isFinite) && scale > 0) view = { scale, x, y, fit: fit === true };
  } catch {
    // Ничего не сохранено: картинка впишется в окно.
  }
}

function saveView() {
  try {
    localStorage.setItem(VIEW_KEY, JSON.stringify(view));
  } catch {
    // Без хранилища вид сохраняется только до перезагрузки.
  }
}

/* ---------- Тема ---------- */

// Начальную тему ставит скрипт в <head>, здесь только переключение.
const root = document.documentElement;
const isDarkTheme = () => root.dataset.theme === 'dark';
const themeColor = name => getComputedStyle(root).getPropertyValue(name).trim();

function toggleTheme() {
  root.dataset.theme = isDarkTheme() ? 'light' : 'dark';
  try {
    localStorage.setItem('theme', root.dataset.theme);
  } catch {
    // Без хранилища выбор действует до перезагрузки.
  }
  updateThemeButton();
  redraw();   // рамка фото и фон в «Обрезке» тоже зависят от темы
}

function updateThemeButton() {
  const label = isDarkTheme() ? 'Светлая тема' : 'Тёмная тема';
  $('theme').dataset.tip = label;
  $('theme').setAttribute('aria-label', label);
  document.querySelector('meta[name="theme-color"]').content = themeColor('--panel');
}

/* ---------- Обучение ---------- */

// Подсказка под кнопкой рассказывает об инструменте, пока его не попробуют впервые.
const SEEN_TOOLS_KEY = 'seenTools';
let seenTools = loadSeenTools();
let coachTool = '';   // о каком инструменте подсказка сейчас на экране

function loadSeenTools() {
  try {
    return new Set(JSON.parse(localStorage.getItem(SEEN_TOOLS_KEY)) ?? []);
  } catch {
    return new Set();   // хранилище недоступно или в нём мусор
  }
}

function saveSeenTools() {
  try {
    localStorage.setItem(SEEN_TOOLS_KEY, JSON.stringify([...seenTools]));
  } catch {
    // Без хранилища обучение просто повторится в следующий раз.
  }
}

function placeUnder(hint, button) {
  const box = button.getBoundingClientRect();
  const toolbar = controls.getBoundingClientRect();
  hint.style.left = `${box.left + box.width / 2 - toolbar.left}px`;
  hint.style.top = `${box.bottom - toolbar.top + 10}px`;
}

// Колесо без Ctrl ничего не меняет, если у инструмента нет кисти: подсказываем, как масштабировать.
let zoomHintTimer = 0;
function showZoomHint() {
  placeUnder($('zoomHint'), $('zoomLevel'));
  $('zoomHint').hidden = false;
  clearTimeout(zoomHintTimer);
  zoomHintTimer = setTimeout(hideZoomHint, 2500);
}

function hideZoomHint() {
  clearTimeout(zoomHintTimer);
  $('zoomHint').hidden = true;
}

function updateCoach() {
  const coach = $('coach');
  if (!image || seenTools.has(tool())) {
    coach.hidden = true;
    coachTool = '';
    return;
  }

  const label = controls.querySelector('[name="tool"]:checked').closest('label');
  placeUnder(coach, label);
  if (coachTool === tool()) return;

  coachTool = tool();
  coach.textContent = label.dataset.coach;
  coach.hidden = true;
  coach.getBoundingClientRect();   // пересчёт разметки перезапускает переход
  coach.hidden = false;
}

function finishCoach() {
  if ($('coach').hidden) return;
  seenTools.add(tool());
  saveSeenTools();
  updateCoach();
}

/* ---------- События ---------- */

const cursorOf = ({ clientX, clientY }) => ({ clientX, clientY });

canvas.addEventListener('pointerdown', event => {
  const wantsPan = event.button === 1 || (event.button === 0 && isHandActive());
  if (drag || pan || (event.button !== 0 && !wantsPan)) return;
  if (event.button === 0 && !spaceHeld) finishCoach();   // инструментом начали пользоваться
  canvas.setPointerCapture(event.pointerId);
  hover = cursorOf(event);
  if (wantsPan) {
    pan = { pointerId: event.pointerId, ...hover };
    updateCursor();
    redraw();
    return;
  }

  const start = toImagePoint(event);
  // Нажатие мимо ручек открытой области завершает набор.
  if (typing && !handleAt(textFrame(typing.item), start)) finishText();
  drag = { pointerId: event.pointerId, before: state, start, update: tools[tool()](start, state) };
  if (isPaintTool()) state = drag.update(start);   // одиночный клик ручкой ставит точку
  redraw();
});

canvas.addEventListener('pointermove', event => {
  const active = drag ?? pan;
  if (active && active.pointerId !== event.pointerId) return;
  hover = cursorOf(event);
  if (pan) {
    const { clientX, clientY } = pan;
    Object.assign(pan, hover);
    const before = view;
    setView({ ...view, fit: false, x: view.x + hover.clientX - clientX, y: view.y + hover.clientY - clientY });
    // Картинка помещается целиком и никуда не сдвинулась: вид остаётся вписанным.
    if (Math.abs(view.x - before.x) < 0.5 && Math.abs(view.y - before.y) < 0.5) view.fit = before.fit;
    return;
  }
  if (drag) state = drag.update(toImagePoint(event));
  else updateCursor();
  if (drag || brushInput()) redraw();
});

function endPan(event) {
  if (pan?.pointerId !== event.pointerId) return;
  pan = null;
  updateCursor();
  redraw();
}
canvas.addEventListener('pointerup', endPan);
canvas.addEventListener('pointercancel', endPan);

canvas.addEventListener('pointerup', event => {
  if (drag?.pointerId !== event.pointerId) return;
  const { before, start } = drag;
  drag = null;
  if (state !== before && !isAccidental(before, start, toImagePoint(event))) {
    const drawn = state.strokes.at(-1);
    if (tool() === 'text' && !drawn.text) {
      state = before;   // новая область попадёт в историю вместе с текстом
      openEditor(drawn);
    } else {
      commit(before);
    }
    return;
  }

  state = before;
  refresh();
  const clicked = tool() === 'text' && !typing && textAt(start);
  if (clicked) openEditor(clicked, clicked);
});

canvas.addEventListener('pointercancel', event => {
  if (drag?.pointerId === event.pointerId) cancelDrag();
});

canvas.addEventListener('pointerleave', () => {
  if (drag || pan) return;
  hover = null;
  redraw();
});

// Иначе средняя кнопка включает автопрокрутку браузера, а ручки области отбирают у текста клавиатуру.
canvas.addEventListener('mousedown', event => {
  if (event.button === 1 || typing) event.preventDefault();
});

// Шаг около 10% от текущего размера: мелкая кисть меняется точно, крупная быстро.
function resizeBrush(direction) {
  const input = brushInput();
  const size = Number(input.value);
  input.value = size + direction * Math.max(1, Math.round(size * 0.1));   // границы держит сам ползунок
  restyleText(input.name);
  saveSettings();
  redraw();
}

// Колесо меняет размер кисти, Ctrl+колесо масштабирует вид.
// Щипок на тачпаде браузер тоже присылает как Ctrl+колесо, только мелкими шагами.
// Слушаем весь stage, чтобы колесо работало и над полем, где набирают надпись.
let brushScroll = 0;
stage.addEventListener('wheel', event => {
  if (!image) return;
  event.preventDefault();
  const delta = event.deltaY * (event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 33 : 1);

  if (!event.ctrlKey) {
    if (drag || !delta) return;
    if (!brushInput()) {
      showZoomHint();
      return;
    }
    // Копим мелкие шаги тачпада, иначе размер улетает за одно движение.
    brushScroll += delta;
    if (Math.abs(brushScroll) < 30) return;
    resizeBrush(-Math.sign(brushScroll));
    brushScroll = 0;
    return;
  }

  hideZoomHint();
  const speed = Math.abs(delta) < 50 ? 0.01 : 0.002;
  const box = canvas.getBoundingClientRect();
  hover = cursorOf(event);
  zoomTo(view.scale * Math.exp(-delta * speed),
    { x: event.clientX - box.left, y: event.clientY - box.top });
}, { passive: false });

controls.addEventListener('submit', event => event.preventDefault());
controls.addEventListener('input', event => {
  if (event.target === $('file')) return;
  if (event.target.name === 'tool') finishText();
  restyleText(event.target.name);
  refresh();
});

// Кнопки и ползунки не должны отбирать у набираемой надписи клавиатуру.
controls.addEventListener('mousedown', event => {
  if (typing && event.target.closest('button')) event.preventDefault();
});
controls.addEventListener('change', event => {
  if (typing && event.target !== $('file')) editor.focus({ preventScroll: true });
});

editor.addEventListener('input', () => {
  typing.item = layoutText({ ...typing.item, text: editor.value });
  redraw();
});

$('file').addEventListener('change', event => {
  const [file] = event.target.files;
  if (file) openFile(file);
  event.target.value = '';   // чтобы тот же файл можно было выбрать повторно
});

$('blank').addEventListener('click', openBlank);

$('clearArea').addEventListener('click', () => resetTool('focus'));

$('clearCrop').addEventListener('click', () => resetTool('crop'));

$('coach').addEventListener('click', finishCoach);

for (const button of document.querySelectorAll('.help-open')) {
  button.addEventListener('click', () => $('help').showModal());
}

$('theme').addEventListener('click', toggleTheme);
$('undo').addEventListener('click', undo);
$('copy').addEventListener('click', copyPng);
$('save').addEventListener('click', savePng);
$('zoomIn').addEventListener('click', zoomIn);
$('zoomOut').addEventListener('click', zoomOut);
$('zoomLevel').addEventListener('click', () => zoomTo(1));
$('zoomFit').addEventListener('click', fitView);

// Клавиши сверяем по code, а не по key: так они работают и в русской раскладке.
const zoomKeys = {
  Equal: zoomIn, NumpadAdd: zoomIn,
  Minus: zoomOut, NumpadSubtract: zoomOut,
  Digit0: fitView, Numpad0: fitView,
};

const resetKeys = ['Delete', 'Backspace'];

document.addEventListener('keydown', event => {
  if ($('help').open) return;   // в справке клавиши работают как обычно, Esc её закрывает

  if (!$('coach').hidden && (event.key === 'Escape' || event.key === 'Enter')) {
    event.preventDefault();
    if (!event.repeat) finishCoach();
    return;
  }

  if (typing && !isShortcutWhileTyping(event)) return;

  // Пробел перехватываем только над картинкой, чтобы кнопки по-прежнему нажимались с клавиатуры.
  if (event.code === 'Space' && (hover || spaceHeld)) {
    event.preventDefault();
    if (!spaceHeld) setSpaceHeld(true);
    return;
  }

  // Enter: «Обрезка» возвращает к прежнему инструменту, «Акцент» переходит к ручке.
  if (event.key === 'Enter' && isBoxTool() && image && !drag) {
    event.preventDefault();
    if (event.repeat) return;   // иначе зажатый Enter проскочит сразу несколько инструментов
    controls.elements.tool.value = tool() === 'crop' ? lastTool : 'pen';
    refresh();
    return;
  }

  const hasModifier = event.ctrlKey || event.metaKey || event.altKey || event.shiftKey;
  if (event.key === 'Escape' && !hasModifier && !event.repeat && image && !pan) {
    event.preventDefault();
    if (drag) cancelDrag();
    else if (tool() === 'hand') fitView();
    else resetTool(tool());
    return;
  }

  if (resetKeys.includes(event.key) && !hasModifier && !event.repeat && image && !drag && !pan) {
    event.preventDefault();
    // С «Текстом» картинку не сбрасываем: Backspace легко нажать по привычке сразу после набора.
    if (tool() === 'text') deleteTextUnderCursor();
    else location.reload();
    return;
  }

  if (!(event.ctrlKey || event.metaKey) || event.altKey) return;

  if (image && Object.hasOwn(zoomKeys, event.code)) {
    event.preventDefault();
    zoomKeys[event.code]();
  } else if (event.shiftKey) {
    return;
  } else if (event.code === 'KeyZ') {
    event.preventDefault();
    undo();
  } else if (event.code === 'KeyC' && image) {
    event.preventDefault();
    if (!event.repeat) copyPng();
  }
});

// Пока набирают надпись, клавиши принадлежат ей. Нам остаются Enter, Esc, масштаб
// и Ctrl+C, если в надписи ничего не выделено. true - клавишу обрабатываем как обычно.
function isShortcutWhileTyping(event) {
  if (event.isComposing) return false;
  if (event.key === 'Escape' || (event.key === 'Enter' && !event.shiftKey && event.target === editor)) {
    event.preventDefault();
    if (event.key === 'Escape') cancelText();
    else finishText();
    return false;
  }
  if (!(event.ctrlKey || event.metaKey) || event.altKey) return false;
  const copiesImage = event.code === 'KeyC' && editor.selectionStart === editor.selectionEnd;
  return copiesImage || Object.hasOwn(zoomKeys, event.code);
}

document.addEventListener('keyup', event => {
  if (event.code !== 'Space' || !spaceHeld) return;
  event.preventDefault();
  setSpaceHeld(false);
});
window.addEventListener('blur', () => setSpaceHeld(false));

function setSpaceHeld(value) {
  spaceHeld = value;
  updateCursor();
  redraw();
}

document.addEventListener('paste', event => {
  if (event.target === editor && event.clipboardData.types.includes('text/plain')) return;
  event.preventDefault();
  openFrom(event.clipboardData, 'В буфере обмена нет картинки.');
});

document.addEventListener('dragover', event => {
  event.preventDefault();
  stage.classList.add('dragover');
});
document.addEventListener('dragleave', event => {
  if (!event.relatedTarget) stage.classList.remove('dragover');
});
document.addEventListener('drop', event => {
  event.preventDefault();
  stage.classList.remove('dragover');
  openFrom(event.dataTransfer, 'Это не картинка.');
});

// Вид меняется десятки раз в секунду, поэтому пишем его один раз, при уходе со страницы.
window.addEventListener('pagehide', saveView);

new ResizeObserver(resizeCanvas).observe(stage);
updateThemeButton();
loadSettings();
loadView();
refresh();
