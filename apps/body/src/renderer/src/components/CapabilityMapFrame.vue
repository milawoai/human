<script setup lang="ts">
import { ref, watch } from 'vue'
import { themeScheme, themeVariables } from '@shared/theme'
import { currentTheme } from '@renderer/theme'
import catalog from '../../feature-map/capabilities.json?raw'
import documentHtml from '../../feature-map/index.html?raw'
import sheet from '../../feature-map/map.css?raw'
import { mountMap } from '../../feature-map/map.js'

const frame = ref<HTMLIFrameElement>()
const embeddedDocument = documentHtml
  .replace(/<script type="module">[\s\S]*?<\/script>/, '')
  .replace('<link rel="stylesheet" href="./map.css">', () => `<style>${sheet}</style>`)

function syncTheme() {
  const target = frame.value?.contentDocument?.documentElement
  if (!target) return
  for (const [name, value] of Object.entries(themeVariables(currentTheme.value))) {
    target.style.setProperty(name, value)
  }
  target.style.colorScheme = themeScheme(currentTheme.value.id)
}

function initializeMap() {
  const document = frame.value?.contentDocument
  if (!document?.querySelector('#branches')) return
  syncTheme()
  mountMap(document, { source: catalog })
}

watch(currentTheme, syncTheme)
</script>

<template>
  <iframe
    ref="frame"
    class="capability-map"
    :srcdoc="embeddedDocument"
    title="Human 功能地图"
    sandbox="allow-same-origin"
    @load="initializeMap"
  />
</template>

<style scoped>
.capability-map {
  display: block;
  width: 100%;
  height: 70vh;
  min-height: 26rem;
  border: 1px solid var(--human-border);
  border-radius: var(--human-radius-card);
}
</style>
