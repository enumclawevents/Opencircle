(() => {
  const host = document.getElementById("eventsChartSvgHost");
  const svg = host?.querySelector("svg");
  // Individual-event annotations have their own layout and stable marker handling.
  if (!svg || host.hasAttribute("data-event-days")) return;
  const box = svg.viewBox.baseVal;
  const width = box.width, height = box.height;
  if (!width || !height) return;
  const texts = [...svg.querySelectorAll("text")].map(node => ({
    node, x: Number(node.getAttribute("x") || 0), y: Number(node.getAttribute("y") || 0),
    transform: node.getAttribute("transform"), visibility: node.getAttribute("visibility"),
  }));
  const hasPlot = !!svg.querySelector("[data-chart-hit]");
  const plot = document.createElementNS("http://www.w3.org/2000/svg", "g");
  if (hasPlot) {
    [...svg.children].filter(node => node.tagName.toLowerCase() !== "text").forEach(node => plot.appendChild(node));
    svg.insertBefore(plot, svg.firstChild);
  }
  const originalHeight = svg.style.height;
  let queued = false;
  const restoreAttribute = (node, name, value) => value === null ? node.removeAttribute(name) : node.setAttribute(name, value);
  function layout() {
    const available = host.clientWidth;
    if (!available) return;
    const compact = available < 800;
    svg.style.height = compact ? "240px" : originalHeight;
    const bounds = svg.getBoundingClientRect(), sx = bounds.width / width, sy = bounds.height / height;
    if (!sx || !sy) return;
    if (!compact) {
      plot.removeAttribute("transform");
      delete svg.dataset.mobilePlotScale; delete svg.dataset.mobilePlotOffset;
      texts.forEach(({node, x, y, transform, visibility}) => {
        node.setAttribute("x", x); node.setAttribute("y", y);
        restoreAttribute(node, "transform", transform); restoreAttribute(node, "visibility", visibility);
      });
      return;
    }
    // Match the existing overview plot's 56/58-unit axis gutters, reserving
    // enough actual screen pixels for readable values on both independent axes.
    const left = 48 / sx, right = 48 / sx;
    const scale = hasPlot ? Math.max(0, width - left - right) / (width - 56 - 58) : 1;
    const offset = hasPlot ? left - 56 * scale : 0;
    if (hasPlot) plot.setAttribute("transform", `translate(${offset} 0) scale(${scale} 1)`);
    svg.dataset.mobilePlotScale = String(scale); svg.dataset.mobilePlotOffset = String(offset);
    const dates = [];
    texts.forEach(item => {
      const {node, x, y} = item;
      const isDate = hasPlot && y > height - 20;
      const px = isDate ? x * scale + offset : x;
      const py = isDate ? (bounds.height - 5) / sy : y;
      node.setAttribute("x", "0"); node.setAttribute("y", "0");
      node.setAttribute("transform", `translate(${px} ${py}) scale(${1 / sx} ${1 / sy})`);
      restoreAttribute(node, "visibility", item.visibility);
      if (isDate) dates.push(item);
    });
    // Keep both boundary dates; hide only intermediate labels that collide.
    const ordered = dates.map(item => ({...item, rect: item.node.getBoundingClientRect()})).sort((a,b) => a.rect.left-b.rect.left);
    let edge = -Infinity;
    const last = ordered[ordered.length - 1];
    ordered.forEach((item, index) => {
      const boundary = index === 0 || item === last;
      const overlaps = item.rect.left < edge + 8 || (item !== last && last && item.rect.right + 8 > last.rect.left);
      if (!boundary && overlaps) item.node.setAttribute("visibility", "hidden");
      else edge = item.rect.right;
    });
  }
  function schedule() {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => { queued = false; layout(); });
  }
  if (window.ResizeObserver) new ResizeObserver(schedule).observe(host);
  window.addEventListener("resize", schedule);
  layout();
})();
