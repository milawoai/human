export function mountMap(document, { source, load } = {}) {
  const branches = document.querySelector('#branches');
  const details = document.querySelector('#details');
  const search = document.querySelector('#search');
  const status = document.querySelector('#status');
  const feedback = document.querySelector('#feedback');
  const collapsed = new Set();
  let catalog;
  let selectedId;
  let appliedSource;
  let lastError;

  function element(tag, text, className) {
    const node = document.createElement(tag);
    if (text) node.textContent = text;
    if (className) node.className = className;
    return node;
  }

  function field(list, title, value) {
    if (!value) return;
    const group = element('div', '', 'field');
    group.append(element('dt', title), element('dd', value));
    list.append(group);
  }

  function renderDetails(feature) {
    if (!feature) {
      details.replaceChildren(element('p', '选择一个功能查看入口和使用条件。'));
      return;
    }
    const { user, maintainer } = feature;
    const info = element('dl');
    field(info, '在哪里用', user.entry);
    field(info, '使用限制', user.limits);
    field(info, '运行前提', feature.runtimePrerequisites.map(key => catalog.prerequisiteDefinitions[key]).filter(Boolean).join(' '));
    const known = catalog.followUps.filter(issue => feature.knownIssues.includes(issue.id)).map(issue => issue.title);
    field(info, '已知问题', known.join('、'));
    const more = element('details');
    const technical = element('dl');
    field(technical, '后续方向', maintainer.expansion);
    field(technical, '关联任务', [maintainer.tracking].flat().join('、'));
    field(technical, '接口', maintainer.interfaces.join('、'));
    more.append(element('summary', '维护信息'), technical);
    details.replaceChildren(
      element('p', catalog.labels.desktopExposure[feature.desktopExposure] + (feature.pilot ? ' · 试点' : ''), 'badge'),
      element('h2', feature.title), element('p', user.summary), info, more
    );
  }

  function render() {
    if (!catalog) return;
    const keyword = search.value.trim().toLocaleLowerCase();
    const groups = new Map();
    const features = catalog.capabilities.filter(feature => (!status.value || feature.desktopExposure === status.value)
      && (!keyword || [feature.title, feature.category, feature.user.summary, feature.user.entry]
        .some(text => text.toLocaleLowerCase().includes(keyword))));
    const selected = features.find(feature => feature.id === selectedId);
    for (const feature of features) {
      if (!groups.has(feature.category)) groups.set(feature.category, []);
      groups.get(feature.category).push(feature);
    }
    branches.replaceChildren();
    for (const [category, entries] of groups) {
      const branch = element('details', '', 'branch');
      branch.open = Boolean(keyword) || !collapsed.has(category);
      const label = element('summary', category);
      label.addEventListener('click', () => {
        if (branch.open) collapsed.add(category);
        else collapsed.delete(category);
      });
      const nodes = element('div', '', 'nodes');
      for (const feature of entries) {
        const button = element('button', '', 'node');
        button.type = 'button';
        button.setAttribute('aria-pressed', String(feature.id === selected?.id));
        button.append(element('span', feature.title), element('span', catalog.labels.desktopExposure[feature.desktopExposure], 'badge'));
        button.addEventListener('click', () => {
          selectedId = feature.id;
          nodes.closest('.branches').querySelector('[aria-pressed=true]')?.setAttribute('aria-pressed', 'false');
          button.setAttribute('aria-pressed', 'true');
          renderDetails(feature);
        });
        nodes.append(button);
      }
      branch.append(label, nodes);
      branches.append(branch);
    }
    if (!features.length) branches.append(element('p', '没有匹配的功能。'));
    renderDetails(selected);
  }

  function apply(source) {
    if (source === appliedSource) return;
    const data = JSON.parse(source);
    if (data.schemaVersion !== 2 || !Array.isArray(data.capabilities)) throw new Error('功能数据格式有误。');
    const previous = catalog;
    const filter = status.value;
    try {
      catalog = data;
      status.replaceChildren(new Option('全部状态', ''), ...Object.entries(data.labels.desktopExposure).map(([key, label]) => new Option(label, key)));
      status.value = [...status.options].some(option => option.value === filter) ? filter : '';
      render();
    } catch (error) {
      catalog = previous;
      if (previous) render();
      throw error;
    }
    appliedSource = source;
  }

  function setError(message) {
    if (lastError === message) return;
    lastError = message;
    feedback.textContent = message;
    feedback.hidden = !message;
  }

  async function reload() {
    try {
      apply(await load());
      setError('');
    } catch {
      setError(catalog ? '功能数据暂未更新，正在显示上次可用内容。' : '无法读取功能数据，请检查 capabilities.json。');
    } finally {
      setTimeout(reload, 1500);
    }
  }

  search.addEventListener('input', render);
  status.addEventListener('change', render);
  if (typeof source === 'string') {
    try { apply(source); }
    catch { setError('无法读取功能数据，请检查 capabilities.json。'); }
  } else if (load) void reload();
  else setError('请通过本地网页服务打开，以便读取和实时更新 JSON。');
}
