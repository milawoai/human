/*
 * @Author: zhou shijie.zhou@renren-inc.com
 * @Date: 2025-03-18 10:59:08
 * @LastEditors: zhou shijie.zhou@renren-inc.com
 * @LastEditTime: 2026-02-11 19:35:19
 * @FilePath: /copy_code_desk/src/shared/datas/ipcKey.ts
 * @Description: 这是默认设置,请设置`customMade`, 打开koroFileHeader查看配置 进行设置: https://github.com/OBKoro1/koro1FileHeader/wiki/%E9%85%8D%E7%BD%AE
 */

export const defineHandlers = {
  theme: { status: { desc: '全局主题快照' }, set: { desc: '保存主题并同步所有窗口' } },
  startup: { status: { desc: '本次启动初始化阶段快照' } },
  backendLifecycle: {
    status: { servicesName: 'backend-lifecycle', desc: '后端健康与进程归属' },
    retry: { servicesName: 'backend-lifecycle', desc: '重新检测后端' },
    restart: { servicesName: 'backend-lifecycle', desc: '重启本次托管的服务' },
    applyConfig: { servicesName: 'backend-lifecycle', desc: '应用固定端口与启动策略' },
    openSettings: { servicesName: 'backend-lifecycle', desc: '打开后端诊断设置' }
  },
  jobQueue: {
    openQueue: { desc: '打开后台任务' },
    snapshot: { servicesName: 'backend-lifecycle', desc: '获取任务队列和资源状态' },
    historyUsage: { servicesName: 'backend-lifecycle', desc: '查询历史记录容量与自动清理设置' },
    setRetention: { servicesName: 'backend-lifecycle', desc: '确认并应用历史保留规则' },
    cleanHistory: { servicesName: 'backend-lifecycle', desc: '预览并确认清理已结束任务' },
    clearFence: { servicesName: 'backend-lifecycle', desc: '核实后解除任务资源隔离' }
  },
  toolCenter: {
    openCenter: { desc: '打开工作中心' },
    pickPath: { desc: '选择已存在的目录或普通文件' },
    pickPluginPackage: { desc: '选择插件包目录并识别元数据' },
    request: { servicesName: 'backend-lifecycle', funcName: 'requestToolsCenter', desc: '访问托管后端工具箱与插件管理接口' }
  },
  jobWorkspaces: {
    getSettings: { servicesName: 'job-workspaces', desc: '读取 Job 授权目录与默认目录' },
    addDirectory: { servicesName: 'job-workspaces', desc: '选择并授权 Job 目录' },
    setDefault: { servicesName: 'job-workspaces', desc: '设置 Job 默认目录' },
    revoke: { servicesName: 'job-workspaces', desc: '撤销 Job 目录授权' }
  },
  agent: {
    openPanel: { desc: '打开 Agent 测试面板' },
    requestPlanJob: { servicesName: 'backend-lifecycle', desc: '提交或查询通用 Job' },
    run: { desc: '执行 Pi Agent 任务' },
    submitDurableJob: { desc: '提交只读恢复测试任务' },
    continueDurableJob: { desc: '继续指定的只读恢复测试任务' },
    getRun: { desc: '查询 Pi Agent 运行状态' },
    cancelRun: { desc: '取消指定 Pi Agent 运行' },
    listSessions: { desc: '查询 Agent 会话列表' },
    getSession: { desc: '读取 Agent 会话历史' }
  },
  common: {
    basicTest: {
      desc: '测试'
    },
    getProcessPlatform: {
      servicesName: 'common',
      funcName: 'getProcessPlatform',
      desc: '获取系统平台'
    },
    isLinux: {
      desc: '是否是Linux'
    },
    isMacOS: {
      desc: '是否是Mac'
    },
    isWindows: {
      desc: '是否是windows'
    },
    getStore: {
      desc: '获取缓存'
    },
    setStore: {
      desc: '设置缓存'
    },
    apiRequest: {
      desc: '通用API请求'
    },
    getLocale: {
      desc: '获取当前语言设置'
    },
    setLocale: {
      desc: '设置语言'
    },
    getGlobalShortcuts: {
      desc: '获取全局快捷键信息'
    },
  },
  file: {
    openFolder: {
      desc: '打开文件夹'
    },
    selectFolder: {
      desc: '选择文件夹'
    },
    selectFile: {
      desc: '选择文件'
    },
    saveFile: {
      desc: '保存文件'
    },
    openFiles: {
      desc: '选择文件'
    },
    imageToBase64: {
      desc: '将图片文件转换为base64格式'
    },
    readFileAsArrayBuffer: {
      desc: '读取文件为ArrayBuffer'
    },
    openInTerminal: {
      desc: '在终端中打开路径'
    }
  },
  config: {
    getAllConfigs: {
      desc: '生成configs'
    },
    saveConfig: {
      desc: '保存config'
    },
    getConfigByKey: {
      desc: '获取单个配置项'
    },
    getPetSettings: {
      desc: '获取Pet配置'
    },
    savePetSettings: {
      desc: '保存Pet配置'
    },
    saveConfigItem: {
      desc: '保存单个配置项'
    },
    getSystemVarKeys: {
      desc: '获取系统变量键列表'
    },
    getSystemVarValues: {
      desc: '获取系统变量值列表'
    },
    setSystemVarValues: {
      desc: '设置系统变量值'
    },
    getHearingSettings: {
      desc: '获取录音配置'
    },
    saveHearingSettings: {
      desc: '保存录音配置'
    }
  },
  server: {
    startServer: {
      desc: '启动本地 Express 服务器'
    },
    stopServer: {
      desc: '停止本地 Express 服务器'
    },
    checkServerStatus: {
      desc: '检查本地服务器存活状态'
    },
    getServerPort: {
      desc: '获取本地服务器端口号'
    },
    getServerInterfaces: {
      desc: '获取本地服务器接口清单'
    }
  },
  live2d: {
    setSpeechPlaybackState: { desc: '更新会话播报令牌或使待播放语音失效' },
    isSpeechPlaybackCurrent: { desc: '实际开始播放前核实会话播报令牌' },
    synthesizeTts: {
      desc: '通过已安装的 TTS 插件合成语音'
    },
    getPetModels: {
      desc: '获取Live2D模型列表'
    },
    openWindow: {
      desc: '打开Live2D窗口'
    },
    getCurrentModelInfo: {
      desc: '获取当前Live2D模型信息'
    },
    playMotion: {
      desc: '播放指定Live2D动作'
    },
    setExpression: {
      desc: '设置指定Live2D表情'
    },
    perform: {
      desc: '执行Pet最小表现协议'
    }
  },
  sense: {
    startHearing: {
      desc: '开启监听'
    },
    stopHearing: {
      desc: '停止监听'
    },
    getHearingStatus: {
      desc: '获取监听状态'
    },
    setAutoPasteToFocusedApp: {
      desc: '设置字幕自动粘贴到焦点应用'
    },
    submitHearingQuestion: {
      desc: '提交语音提问文本到后续流程'
    },
    submitRewriteConfirmed: {
      desc: '提交确认后的书面问题'
    },
    openHearingPanel: {
      desc: '打开录音面板'
    },
    closeHearingPanel: {
      desc: '关闭录音面板'
    },
    openChatPanel: {
      desc: '打开语音会话窗口'
    },
    closeChatPanel: {
      desc: '关闭语音会话窗口'
    },
    consumePendingHearingConfirmed: {
      desc: '消费待投递的确认问题'
    },
    getCurrentCompanionConversation: {
      desc: '读取最后打开的陪伴会话'
    },
    createCompanionConversation: {
      desc: '创建新的陪伴会话'
    },
    getCompanionTranscript: {
      desc: '读取陪伴会话当前分支的完整历史'
    },
    submitCompanionQuestion: {
      desc: '会话窗口提交问题到通用问答入口'
    },
    getAgentDelegationJob: {
      desc: '读取会话中的 Claude 子 Agent 任务状态'
    },
    getAgentDelegationResult: {
      desc: '读取 Claude 子 Agent 分析报告与证据'
    },
    cancelAgentDelegationJob: {
      desc: '取消会话中的 Claude 子 Agent 任务'
    },
    listAsrModels: {
      desc: '获取 ASR 模型列表'
    }
  },
  modelConfig: {
    list: {
      desc: '列出模型档案与当前默认（human-48b 可视化模型配置）'
    },
    switchModel: {
      desc: '切换默认档案/模型（写回 config.json 与 profiles.json）'
    },
    remoteModels: {
      desc: '服务端代理拉取档案通道的可用模型清单（密钥不出后端）'
    },
    probe: {
      desc: '探测 baseUrl（OpenAI 兼容 /models 或 Ollama /api/tags），可带密钥变量名'
    },
    validateAll: {
      desc: '校验全部档案配置与连通'
    },
    // 模型配置页增强（human-33k）
    readProfilesFile: {
      desc: '读取 profiles.json 源码与修订号（密钥样字段已隐藏）'
    },
    saveProfilesFile: {
      desc: '校验并保存 profiles.json；dryRun 为 true 时只校验'
    },
    upsertProfile: {
      desc: '新增或替换一个模型档案'
    },
    deleteProfile: {
      desc: '删除模型档案；默认档案必须指定替代'
    },
    readSecrets: {
      desc: '读取密钥变量名、状态与首尾摘要（不含明文）'
    },
    setSecret: {
      desc: '新增或替换一个密钥变量；唯一携带密钥明文的请求'
    },
    clearSecret: {
      desc: '删除一个密钥变量；仍被档案引用时需要显式确认'
    },
    testConnection: {
      desc: '发送一次最小补全，确认地址、密钥与模型可用'
    }
  },
  window: {
    createPetWindow: {
      desc: '创建Pet窗口'
    },
    closePetWindow: {
      desc: '关闭Pet窗口'
    },
    togglePetWindow: {
      desc: '切换Pet窗口显示状态'
    },
    setPetIgnoreMouseEvents: {
      desc: '设置Pet窗口鼠标穿透'
    },
    resizePetWindow: {
      desc: '调整Pet窗口尺寸'
    },
    movePetWindowBy: {
      desc: '按位移移动Pet窗口'
    },
    getPetCursorPosition: {
      desc: '获取鼠标在Pet窗口内的位置'
    }
  },
}
