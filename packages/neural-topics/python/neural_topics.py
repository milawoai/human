"""
Neural Topics — Python 常量导出

与 topics.json 手动保持同步。
所有 Neural Core topic 字符串的唯一 Python 来源。
"""

# ──────────────────────────────────────────────
# Namespaces
# ──────────────────────────────────────────────

NS = {
    "MOTOR_JOB": "motor.job",
    "SENSORY_HEARING": "sensory.hearing.caption_stream",
    "SENSORY_HEARING_QUESTION": "sensory.hearing.question",
    "MOTOR_ANIMATION": "motor.animation.focused_app",
    "BRAIN_INIT": "brain.init",
    "BRAIN_CORTEX_CHAT": "brain.cortex.chat",
    "BRAIN_CORTEX_REWRITE": "brain.cortex.rewrite",
    "BRAIN_CORTEX_ANSWER": "brain.cortex.answer",
    "BRAIN_LANGUAGE_MODELS": "brain.language.models",
    "BRAIN_LANGUAGE_OAUTH": "brain.language.oauth",
    "BRAIN_LANGUAGE_PROVIDERS": "brain.language.providers",
    "BRAIN_LANGUAGE_PROFILES": "brain.language.profiles",
    "BRAIN_LANGUAGE_SECRETS": "brain.language.secrets",
    "BRAIN_AGENT": "brain.agent",
    "BRAIN_CONVERSATION": "brain.conversation",
    "BRAIN_HIPPOCAMPUS_MEMORY": "brain.hippocampus.memory",
}

# ──────────────────────────────────────────────
# Topics
# ──────────────────────────────────────────────

TOPICS = {
    "MOTOR_JOB_SUBMIT": "motor.job.submit",
    "MOTOR_JOB_GET": "motor.job.get",
    "MOTOR_JOB_QUEUE_GET": "motor.job.queue.get",
    "MOTOR_JOB_CANCEL": "motor.job.cancel",
    "MOTOR_JOB_CONTINUE": "motor.job.continue",
    "MOTOR_JOB_RESULT": "motor.job.result",
    "MOTOR_JOB_CHANGED": "motor.job.changed",
    "MOTOR_JOB_SETTLED": "motor.job.settled",
    "MOTOR_JOB_QUEUE_CHANGED": "motor.job.queue.changed",
    # control
    "SENSORY_HEARING_ENABLE": "sensory.hearing.caption_stream.enable",
    "SENSORY_HEARING_DISABLE": "sensory.hearing.caption_stream.disable",
    # query
    "SENSORY_HEARING_ASR_MODELS": "sensory.hearing.caption_stream.asr_models",
    # event
    "SENSORY_HEARING_PREPARED": "sensory.hearing.caption_stream.prepared",
    "SENSORY_HEARING_STARTED": "sensory.hearing.caption_stream.started",
    "SENSORY_HEARING_VAD_START": "sensory.hearing.caption_stream.vad_start",
    "SENSORY_HEARING_VAD_END": "sensory.hearing.caption_stream.vad_end",
    "SENSORY_HEARING_SEGMENT": "sensory.hearing.caption_stream.segment",
    "SENSORY_HEARING_STOPPED": "sensory.hearing.caption_stream.stopped",
    "SENSORY_HEARING_ERROR": "sensory.hearing.caption_stream.error",
    "SENSORY_HEARING_QUESTION_FINALIZED": "sensory.hearing.question.finalized",
    # motor.animation.focused_app — command
    "MOTOR_ANIMATION_INPUT_TEXT_TO_FOCUSED_APP": "motor.animation.focused_app.input_text",
    # brain.init — command & event
    "BRAIN_INIT_EXECUTE": "brain.init.execute",
    "BRAIN_INIT_DONE": "brain.init.init_done",
    "BRAIN_INIT_ERROR": "brain.init.init_error",
    # brain.cortex.chat — command
    "BRAIN_CORTEX_CHAT_COMPLETE": "brain.cortex.chat.complete",
    "BRAIN_CORTEX_CHAT_STREAM": "brain.cortex.chat.stream",
    "BRAIN_CORTEX_REWRITE_REQUESTED": "brain.cortex.rewrite.requested",
    "BRAIN_CORTEX_REWRITE_COMPLETED": "brain.cortex.rewrite.completed",
    "BRAIN_CORTEX_ASK_REQUESTED": "brain.cortex.ask.requested",
    "BRAIN_CORTEX_ANSWER_STREAM_THINK": "brain.cortex.answer.stream.think",
    "BRAIN_CORTEX_ANSWER_STREAM_CHUNK": "brain.cortex.answer.stream.chunk",
    "BRAIN_CORTEX_ANSWER_COMPLETED": "brain.cortex.answer.completed",
    "BRAIN_CORTEX_ANSWER_FAILED": "brain.cortex.answer.failed",
    # brain.language.models — query/control
    "BRAIN_LANGUAGE_MODELS_LIST": "brain.language.models.list",
    "BRAIN_LANGUAGE_MODELS_VALIDATE": "brain.language.models.validate",
    "BRAIN_LANGUAGE_MODEL_SWITCH": "brain.language.model.switch",
    # brain.language.oauth — query/command
    "BRAIN_LANGUAGE_OAUTH_PROVIDERS": "brain.language.oauth.providers",
    "BRAIN_LANGUAGE_OAUTH_LOGIN": "brain.language.oauth.login",
    # brain.language.providers / profiles / secrets — 模型配置维护（human-33k）
    "BRAIN_LANGUAGE_PROVIDERS_TEST": "brain.language.providers.test",
    "BRAIN_LANGUAGE_PROFILES_READ": "brain.language.profiles.read",
    "BRAIN_LANGUAGE_PROFILES_SAVE": "brain.language.profiles.save",
    "BRAIN_LANGUAGE_PROFILES_UPSERT": "brain.language.profiles.upsert",
    "BRAIN_LANGUAGE_PROFILES_DELETE": "brain.language.profiles.delete",
    "BRAIN_LANGUAGE_SECRETS_READ": "brain.language.secrets.read",
    "BRAIN_LANGUAGE_SECRETS_SET": "brain.language.secrets.set",
    "BRAIN_LANGUAGE_SECRETS_CLEAR": "brain.language.secrets.clear",
    # brain.agent — command/query/event
    "BRAIN_AGENT_RUN": "brain.agent.run",
    "BRAIN_AGENT_CODING_RUN": "brain.agent.coding.run",
    "BRAIN_AGENT_RUN_EVENT": "brain.agent.run.event",
    "BRAIN_AGENT_SESSION_GET": "brain.agent.session.get",
    "BRAIN_AGENT_SESSION_LIST": "brain.agent.session.list",
    "BRAIN_AGENT_RUN_GET": "brain.agent.run.get",
    "BRAIN_AGENT_RUN_CANCEL": "brain.agent.run.cancel",
    "BRAIN_AGENT_RUN_STATE": "brain.agent.run.state",
    # brain.conversation — command/query
    "BRAIN_CONVERSATION_CREATE": "brain.conversation.create",
    "BRAIN_CONVERSATION_CURRENT_GET": "brain.conversation.current.get",
    "BRAIN_CONVERSATION_TRANSCRIPT_GET": "brain.conversation.transcript.get",
    # brain.hippocampus.memory — command/query
    "BRAIN_HIPPOCAMPUS_MEMORY_WRITE": "brain.hippocampus.memory.write",
    "BRAIN_HIPPOCAMPUS_MEMORY_SEARCH": "brain.hippocampus.memory.search",
    "BRAIN_HIPPOCAMPUS_MEMORY_DOCUMENT_GET": "brain.hippocampus.memory.document.get",
    "BRAIN_HIPPOCAMPUS_MEMORY_CHUNK_GET": "brain.hippocampus.memory.chunk.get",
    "BRAIN_HIPPOCAMPUS_MEMORY_REINDEX": "brain.hippocampus.memory.reindex",
}

VOICE_QUESTION_STATES = {
    "LISTENING": "LISTENING",
    "REWRITING": "REWRITING",
    "WAITING_CONFIRM": "WAITING_CONFIRM",
    "ANSWERING": "ANSWERING",
    "DONE": "DONE",
    "ERROR": "ERROR",
}

# ──────────────────────────────────────────────
# Subscribe patterns
# ──────────────────────────────────────────────

SUB = {
    "SENSORY_HEARING_ALL": "sensory.hearing.caption_stream.*",
}

# ──────────────────────────────────────────────
# Actor definitions
# ──────────────────────────────────────────────

ACTORS = {
    "MOTOR_JOBS": {
        "actorId": "motor-jobs",
        "runtime": "nest",
        "system": "motor",
        "module": "jobs",
    },
    "SENSORY_HEARING": {
        "actorId": "sensory-hearing",
        "runtime": "python",
        "system": "sensory",
        "module": "hearing",
    },
    "MOTOR_ANIMATION": {
        "actorId": "motor-animation",
        "runtime": "nest",
        "system": "motor",
        "module": "animation",
    },
    "BRAIN": {
        "actorId": "brain-main",
        "runtime": "nest",
        "system": "brain",
        "module": "init",
    },
    "BRAIN_CORTEX": {
        "actorId": "brain-main",
        "runtime": "nest",
        "system": "brain",
        "module": "cortex",
    },
    "BRAIN_LANGUAGE": {
        "actorId": "brain-main",
        "runtime": "nest",
        "system": "brain",
        "module": "language-center",
    },
    "BRAIN_AGENT": {
        "actorId": "brain-main",
        "runtime": "nest",
        "system": "brain",
        "module": "agent",
    },
    "BRAIN_CONVERSATION": {
        "actorId": "brain-main",
        "runtime": "nest",
        "system": "brain",
        "module": "conversation",
    },
    "BRAIN_HIPPOCAMPUS": {
        "actorId": "brain-main",
        "runtime": "nest",
        "system": "brain",
        "module": "hippocampus",
    },
}

# ──────────────────────────────────────────────
# Capabilities
# ──────────────────────────────────────────────

CAPABILITIES = [
    {
        "id": "motor.job.queue.get",
        "actor": ACTORS["MOTOR_JOBS"],
        "topic": TOPICS["MOTOR_JOB_QUEUE_GET"],
        "kinds": ["query"],
        "mode": "once",
        "enabled": True,
        "online": True,
    },
    {
        "id": "sensory.hearing.caption_stream",
        "actor": ACTORS["SENSORY_HEARING"],
        "topic": TOPICS["SENSORY_HEARING_ENABLE"],
        "kinds": ["control"],
        "mode": "stream",
        "enabled": True,
        "online": True,
    },
    {
        "id": "sensory.hearing.caption_stream.stop",
        "actor": ACTORS["SENSORY_HEARING"],
        "topic": TOPICS["SENSORY_HEARING_DISABLE"],
        "kinds": ["control"],
        "mode": "once",
        "enabled": True,
        "online": True,
    },
    {
        "id": "sensory.hearing.caption_stream.asr_models",
        "actor": ACTORS["SENSORY_HEARING"],
        "topic": TOPICS["SENSORY_HEARING_ASR_MODELS"],
        "kinds": ["query"],
        "mode": "once",
        "enabled": True,
        "online": True,
    },
    {
        "id": "brain.init",
        "actor": ACTORS["BRAIN"],
        "topic": TOPICS["BRAIN_INIT_EXECUTE"],
        "kinds": ["command"],
        "mode": "once",
        "enabled": True,
        "online": True,
    },
    {
        "id": "motor.animation.focused_app.input_text",
        "actor": ACTORS["MOTOR_ANIMATION"],
        "topic": TOPICS["MOTOR_ANIMATION_INPUT_TEXT_TO_FOCUSED_APP"],
        "kinds": ["command"],
        "mode": "once",
        "enabled": True,
        "online": True,
    },
    {
        "id": "brain.language.oauth.providers",
        "actor": ACTORS["BRAIN_CORTEX"],
        "topic": TOPICS["BRAIN_LANGUAGE_OAUTH_PROVIDERS"],
        "kinds": ["query"],
        "mode": "once",
        "enabled": True,
        "online": True,
    },
    {
        "id": "brain.language.oauth.login",
        "actor": ACTORS["BRAIN_CORTEX"],
        "topic": TOPICS["BRAIN_LANGUAGE_OAUTH_LOGIN"],
        "kinds": ["command"],
        "mode": "once",
        "enabled": True,
        "online": True,
    },
    # 模型配置维护（human-33k）：连通测试发送一次最小补全，其余为档案与密钥的受控读写
    {
        "id": "brain.language.providers.test",
        "actor": ACTORS["BRAIN_CORTEX"],
        "topic": TOPICS["BRAIN_LANGUAGE_PROVIDERS_TEST"],
        "kinds": ["command"],
        "mode": "once",
        "enabled": True,
        "online": True,
    },
    {
        "id": "brain.language.profiles.read",
        "actor": ACTORS["BRAIN_CORTEX"],
        "topic": TOPICS["BRAIN_LANGUAGE_PROFILES_READ"],
        "kinds": ["query"],
        "mode": "once",
        "enabled": True,
        "online": True,
    },
    {
        "id": "brain.language.profiles.save",
        "actor": ACTORS["BRAIN_CORTEX"],
        "topic": TOPICS["BRAIN_LANGUAGE_PROFILES_SAVE"],
        "kinds": ["command"],
        "mode": "once",
        "enabled": True,
        "online": True,
    },
    {
        "id": "brain.language.profiles.upsert",
        "actor": ACTORS["BRAIN_CORTEX"],
        "topic": TOPICS["BRAIN_LANGUAGE_PROFILES_UPSERT"],
        "kinds": ["command"],
        "mode": "once",
        "enabled": True,
        "online": True,
    },
    {
        "id": "brain.language.profiles.delete",
        "actor": ACTORS["BRAIN_CORTEX"],
        "topic": TOPICS["BRAIN_LANGUAGE_PROFILES_DELETE"],
        "kinds": ["command"],
        "mode": "once",
        "enabled": True,
        "online": True,
    },
    {
        "id": "brain.language.secrets.read",
        "actor": ACTORS["BRAIN_CORTEX"],
        "topic": TOPICS["BRAIN_LANGUAGE_SECRETS_READ"],
        "kinds": ["query"],
        "mode": "once",
        "enabled": True,
        "online": True,
    },
    {
        "id": "brain.language.secrets.set",
        "actor": ACTORS["BRAIN_CORTEX"],
        "topic": TOPICS["BRAIN_LANGUAGE_SECRETS_SET"],
        "kinds": ["command"],
        "mode": "once",
        "enabled": True,
        "online": True,
    },
    {
        "id": "brain.language.secrets.clear",
        "actor": ACTORS["BRAIN_CORTEX"],
        "topic": TOPICS["BRAIN_LANGUAGE_SECRETS_CLEAR"],
        "kinds": ["command"],
        "mode": "once",
        "enabled": True,
        "online": True,
    },
    {
        "id": "brain.agent.run",
        "actor": ACTORS["BRAIN_AGENT"],
        "topic": TOPICS["BRAIN_AGENT_RUN"],
        "kinds": ["command"],
        "mode": "stream",
        "enabled": True,
        "online": True,
    },
    {
        "id": "brain.agent.coding.run",
        "actor": ACTORS["BRAIN_AGENT"],
        "topic": TOPICS["BRAIN_AGENT_CODING_RUN"],
        "kinds": ["command"],
        "mode": "stream",
        "enabled": True,
        "online": True,
    },
    {
        "id": "brain.agent.run.get",
        "actor": ACTORS["BRAIN_AGENT"],
        "topic": TOPICS["BRAIN_AGENT_RUN_GET"],
        "kinds": ["query"],
        "mode": "once",
        "enabled": True,
        "online": True,
    },
    {
        "id": "brain.agent.run.cancel",
        "actor": ACTORS["BRAIN_AGENT"],
        "topic": TOPICS["BRAIN_AGENT_RUN_CANCEL"],
        "kinds": ["command"],
        "mode": "once",
        "enabled": True,
        "online": True,
    },
    {
        "id": "brain.agent.session.get",
        "actor": ACTORS["BRAIN_AGENT"],
        "topic": TOPICS["BRAIN_AGENT_SESSION_GET"],
        "kinds": ["query"],
        "mode": "once",
        "enabled": True,
        "online": True,
    },
    {
        "id": "brain.agent.session.list",
        "actor": ACTORS["BRAIN_AGENT"],
        "topic": TOPICS["BRAIN_AGENT_SESSION_LIST"],
        "kinds": ["query"],
        "mode": "once",
        "enabled": True,
        "online": True,
    },
    {
        "id": "brain.conversation.create",
        "actor": ACTORS["BRAIN_CONVERSATION"],
        "topic": TOPICS["BRAIN_CONVERSATION_CREATE"],
        "kinds": ["command"],
        "mode": "once",
        "enabled": True,
        "online": True,
    },
    {
        "id": "brain.conversation.current.get",
        "actor": ACTORS["BRAIN_CONVERSATION"],
        "topic": TOPICS["BRAIN_CONVERSATION_CURRENT_GET"],
        "kinds": ["query"],
        "mode": "once",
        "enabled": True,
        "online": True,
    },
    {
        "id": "brain.conversation.transcript.get",
        "actor": ACTORS["BRAIN_CONVERSATION"],
        "topic": TOPICS["BRAIN_CONVERSATION_TRANSCRIPT_GET"],
        "kinds": ["query"],
        "mode": "once",
        "enabled": True,
        "online": True,
    },
    {
        "id": "brain.hippocampus.memory.write",
        "actor": ACTORS["BRAIN_HIPPOCAMPUS"],
        "topic": TOPICS["BRAIN_HIPPOCAMPUS_MEMORY_WRITE"],
        "kinds": ["command"],
        "mode": "once",
        "enabled": True,
        "online": True,
    },
    {
        "id": "brain.hippocampus.memory.search",
        "actor": ACTORS["BRAIN_HIPPOCAMPUS"],
        "topic": TOPICS["BRAIN_HIPPOCAMPUS_MEMORY_SEARCH"],
        "kinds": ["query"],
        "mode": "once",
        "enabled": True,
        "online": True,
    },
    {
        "id": "brain.hippocampus.memory.document.get",
        "actor": ACTORS["BRAIN_HIPPOCAMPUS"],
        "topic": TOPICS["BRAIN_HIPPOCAMPUS_MEMORY_DOCUMENT_GET"],
        "kinds": ["query"],
        "mode": "once",
        "enabled": True,
        "online": True,
    },
    {
        "id": "brain.hippocampus.memory.chunk.get",
        "actor": ACTORS["BRAIN_HIPPOCAMPUS"],
        "topic": TOPICS["BRAIN_HIPPOCAMPUS_MEMORY_CHUNK_GET"],
        "kinds": ["query"],
        "mode": "once",
        "enabled": True,
        "online": True,
    },
    {
        "id": "brain.hippocampus.memory.reindex",
        "actor": ACTORS["BRAIN_HIPPOCAMPUS"],
        "topic": TOPICS["BRAIN_HIPPOCAMPUS_MEMORY_REINDEX"],
        "kinds": ["command"],
        "mode": "once",
        "enabled": True,
        "online": True,
    },
]

# ──────────────────────────────────────────────
# Subscribe config
# ──────────────────────────────────────────────

SUBSCRIBE_TOPICS = [SUB["SENSORY_HEARING_ALL"]]
SUBSCRIBE_KINDS = ["control"]

# ──────────────────────────────────────────────
# Event type → topic 映射
# ──────────────────────────────────────────────

EVENT_TOPIC_MAP = {
    "prepared": TOPICS["SENSORY_HEARING_PREPARED"],
    "started": TOPICS["SENSORY_HEARING_STARTED"],
    "vad_start": TOPICS["SENSORY_HEARING_VAD_START"],
    "vad_end": TOPICS["SENSORY_HEARING_VAD_END"],
    "segment_ready": TOPICS["SENSORY_HEARING_SEGMENT"],
    "stopped": TOPICS["SENSORY_HEARING_STOPPED"],
    "error": TOPICS["SENSORY_HEARING_ERROR"],
}


# ──────────────────────────────────────────────
# 便捷方法
# ──────────────────────────────────────────────

def is_topic_in_namespace(topic: str, ns: str) -> bool:
    return topic.startswith(ns + ".")


def is_caption_stream_topic(topic: str) -> bool:
    return is_topic_in_namespace(topic, NS["SENSORY_HEARING"])
