# -*- coding: utf-8 -*-
"""规则配置与基础判定：多版型（9/10/12 人）、角色定义、屠边胜负判定。"""

from __future__ import annotations

ROLES = {
    "wolf": {
        "name": "狼人",
        "camp": "wolf",
        "short": "每晚与队友共同袭击一名玩家（可自刀）；白天发言阶段可自爆",
        "desc": "狼人阵营。每晚与狼队友共同选择一名存活玩家袭击，也可以自刀骗取女巫解药；白天要伪装成好人，白天发言阶段可以自爆：亮明身份立即出局，当天剩余发言与投票终止，直接进入黑夜。",
    },
    "wolfking": {
        "name": "狼王",
        "camp": "wolf",
        "short": "狼人阵营；被放逐或被猎人带走时可开枪带走一人；白天发言阶段可自爆",
        "desc": "狼人阵营。每晚参与狼队行动；被投票放逐或被猎人开枪带走时，可以开枪带走一名存活玩家；被女巫毒杀、被狼人袭击或自爆出局时不能开枪。白天发言阶段可以自爆：亮明身份立即出局，当天剩余发言与投票终止，直接进入黑夜。",
    },
    "seer": {
        "name": "预言家",
        "camp": "good",
        "short": "每晚查验一名玩家是狼人还是好人",
        "desc": "好人阵营。每晚可以查验一名存活玩家，得知其身份是「狼人」还是「好人」。",
    },
    "witch": {
        "name": "女巫",
        "camp": "good",
        "short": "拥有解药和毒药各一瓶",
        "desc": "好人阵营。解药可救活当晚被狼人击杀的玩家，毒药可毒杀一名存活玩家；每晚最多用一瓶药，仅首夜可自救。",
    },
    "hunter": {
        "name": "猎人",
        "camp": "good",
        "short": "出局时可开枪带走一名玩家",
        "desc": "好人阵营。被狼人击杀或被投票放逐时，可以开枪带走一名存活玩家；被女巫毒杀时不能开枪。",
    },
    "guard": {
        "name": "守卫",
        "camp": "good",
        "short": "每晚守护一名玩家，不能连续两晚守同一人",
        "desc": "好人阵营。每晚可以守护一名存活玩家（可以守自己或空守），不能连续两晚守护同一人。被守护的玩家不会被狼人袭击出局；但若守卫与女巫解药同时保护同一人（同守同救），该玩家依然出局。守卫的守护挡不住女巫的毒药。",
    },
    "idiot": {
        "name": "白痴",
        "camp": "good",
        "short": "被投票放逐时翻牌免死，但从此失去投票权",
        "desc": "好人阵营。被投票放逐时翻开身份牌，免除本次放逐留在场上，但从此失去投票权（仍可发言），也不能再被投票；被狼人袭击或被女巫毒杀时正常出局。",
    },
    "villager": {
        "name": "平民",
        "camp": "good",
        "short": "没有技能，靠发言和投票找狼",
        "desc": "好人阵营。没有夜间技能，依靠白天的发言与投票找出狼人。",
    },
}

WOLF_ROLES = ("wolf", "wolfking")
GOD_ROLES = ("seer", "witch", "hunter", "guard", "idiot")

BOARDS = {
    "9p_yunvlie": {
        "id": "9p_yunvlie",
        "name": "9 人局 · 预女猎",
        "subtitle": "三神三狼三民 · 经典入门",
        "eyebrow": "9 人局 · 三神三狼三民",
        "players": 9,
        "roles": {
            "wolf": 3,
            "seer": 1,
            "witch": 1,
            "hunter": 1,
            "villager": 3,
        },
        "chips": ["预言家 · 每晚查验", "女巫 · 解药 / 毒药", "猎人 · 出局开枪", "屠边胜负"],
        "rules_text": "经典入门板子：3 狼人 + 预言家、女巫、猎人 + 3 平民。女巫仅首夜可自救，每晚最多用一瓶药；猎人被女巫毒杀不能开枪；平票进入 PK 发言与重投；狼人可选择自刀；狼人白天发言阶段可自爆（亮明身份出局，当天剩余发言与投票终止，直接进入黑夜）。",
    },
    "10p_yunvlie": {
        "id": "10p_yunvlie",
        "name": "10 人局 · 预女猎",
        "subtitle": "三神三狼四民 · 多一民的推理局",
        "eyebrow": "10 人局 · 三神三狼四民",
        "players": 10,
        "roles": {
            "wolf": 3,
            "seer": 1,
            "witch": 1,
            "hunter": 1,
            "villager": 4,
        },
        "chips": ["预言家 · 每晚查验", "女巫 · 解药 / 毒药", "猎人 · 出局开枪", "屠边胜负"],
        "rules_text": "在 9 人局基础上多一名平民：3 狼人 + 预言家、女巫、猎人 + 4 平民。神职更少而平民更多，狼人更容易屠民，好人需要更谨慎地分辨真假预言家；狼人白天发言阶段可自爆（亮明身份出局，当天剩余发言与投票终止，直接进入黑夜）。",
    },
    "12p_yunvlieshou": {
        "id": "12p_yunvlieshou",
        "name": "12 人局 · 预女猎守",
        "subtitle": "四神四狼四民 · 守卫登场",
        "eyebrow": "12 人局 · 四神四狼四民",
        "players": 12,
        "roles": {
            "wolf": 4,
            "seer": 1,
            "witch": 1,
            "hunter": 1,
            "guard": 1,
            "villager": 4,
        },
        "chips": ["预言家 · 每晚查验", "女巫 · 解药 / 毒药", "猎人 · 出局开枪", "守卫 · 守护 / 同守同救"],
        "rules_text": "12 人经典守卫局：4 狼人 + 预言家、女巫、猎人、守卫 + 4 平民。守卫每晚守护一名玩家（不能连续两晚守同一人，可自守或空守）；守卫与女巫解药同时保护同一人（同守同救）时该玩家依然出局；守卫挡不住毒药；狼人白天发言阶段可自爆（亮明身份出局，当天剩余发言与投票终止，直接进入黑夜）。",
    },
    "12p_yunvliebai": {
        "id": "12p_yunvliebai",
        "name": "12 人局 · 预女猎白",
        "subtitle": "四神四狼四民 · 白痴登场",
        "eyebrow": "12 人局 · 四神四狼四民",
        "players": 12,
        "roles": {
            "wolf": 4,
            "seer": 1,
            "witch": 1,
            "hunter": 1,
            "idiot": 1,
            "villager": 4,
        },
        "chips": ["预言家 · 每晚查验", "女巫 · 解药 / 毒药", "猎人 · 出局开枪", "白痴 · 翻牌免放逐"],
        "rules_text": "12 人白痴局：4 狼人 + 预言家、女巫、猎人、白痴 + 4 平民。白痴被投票放逐时翻开身份牌，免除本次放逐留在场上，但从此失去投票权且不能再被投票；被狼人袭击或被毒杀时正常出局；狼人白天发言阶段可自爆（亮明身份出局，当天剩余发言与投票终止，直接进入黑夜）。",
    },
    "12p_langwang_shouwei": {
        "id": "12p_langwang_shouwei",
        "name": "12 人局 · 狼王守卫",
        "subtitle": "四神四狼四民 · 狼王开枪",
        "eyebrow": "12 人局 · 三狼一狼王四神四民",
        "players": 12,
        "roles": {
            "wolf": 3,
            "wolfking": 1,
            "seer": 1,
            "witch": 1,
            "hunter": 1,
            "guard": 1,
            "villager": 4,
        },
        "chips": ["预言家 · 每晚查验", "女巫 · 解药 / 毒药", "守卫 · 守护 / 同守同救", "狼王 · 放逐可开枪"],
        "rules_text": "12 人进阶板子：3 狼人 + 狼王 + 预言家、女巫、猎人、守卫 + 4 平民。狼王被投票放逐或被猎人开枪带走时可以开枪带走一名存活玩家；狼王被女巫毒杀、或被狼人袭击或自爆出局时不能开枪；狼人白天发言阶段可自爆（亮明身份出局，当天剩余发言与投票终止，直接进入黑夜）。",
    },
    # ---------------- 带警长（上警）的版型：第 1 天先竞选警长，再公布死讯 ----------------
    "9p_yunvlie_jz": {
        "id": "9p_yunvlie_jz",
        "name": "9 人局 · 预女猎 · 警长",
        "subtitle": "三神三狼三民 · 首日上警竞选警长",
        "eyebrow": "9 人局 · 三神三狼三民 · 警长",
        "players": 9,
        "sheriff": True,
        "roles": {
            "wolf": 3,
            "seer": 1,
            "witch": 1,
            "hunter": 1,
            "villager": 3,
        },
        "chips": ["预言家 · 每晚查验", "女巫 · 解药 / 毒药", "猎人 · 出局开枪", "警长 · 1.5 票 / 定顺序"],
        "rules_text": "9 人局带警长：3 狼人 + 预言家、女巫、猎人 + 3 平民。第 1 天先进行警长竞选（上警→警上发言→退水→警下投票，平票 PK，再平票则警徽流失），之后才公布昨夜死讯；警长放逐投票计 1.5 票，并决定每天从警左还是警右开始发言（警长最后发言）；警长死亡时可将警徽移交给一名存活玩家或撕毁警徽；警上发言阶段狼人自爆则警徽流失并跳过当天白天，直接进入黑夜；其余规则同 9 人局预女猎。",
    },
    "10p_yunvlie_jz": {
        "id": "10p_yunvlie_jz",
        "name": "10 人局 · 预女猎 · 警长",
        "subtitle": "三神三狼四民 · 上警竞选警长",
        "eyebrow": "10 人局 · 三神三狼四民 · 警长",
        "players": 10,
        "sheriff": True,
        "roles": {
            "wolf": 3,
            "seer": 1,
            "witch": 1,
            "hunter": 1,
            "villager": 4,
        },
        "chips": ["预言家 · 每晚查验", "女巫 · 解药 / 毒药", "猎人 · 出局开枪", "警长 · 1.5 票 / 定顺序"],
        "rules_text": "10 人局带警长：3 狼人 + 预言家、女巫、猎人 + 4 平民。第 1 天先上警竞选警长（上警→警上发言→退水→警下投票，平票 PK，再平票警徽流失），之后公布死讯；警长 1.5 票并决定每天发言顺序（警左 / 警右，警长最后发言）；警长死亡可移交警徽或撕警徽；警上自爆吞警徽并跳过当天白天；其余规则同 10 人局预女猎。",
    },
    "12p_yunvliebai_jz": {
        "id": "12p_yunvliebai_jz",
        "name": "12 人局 · 预女猎白 · 警长",
        "subtitle": "四神四狼四民 · 标准上警竞技板",
        "eyebrow": "12 人局 · 四神四狼四民 · 警长",
        "players": 12,
        "sheriff": True,
        "roles": {
            "wolf": 4,
            "seer": 1,
            "witch": 1,
            "hunter": 1,
            "idiot": 1,
            "villager": 4,
        },
        "chips": ["预言家 · 每晚查验", "女巫 · 解药 / 毒药", "猎人 · 出局开枪", "白痴 · 翻牌免放逐", "警长 · 1.5 票 / 定顺序"],
        "rules_text": "12 人标准上警竞技板：4 狼人 + 预言家、女巫、猎人、白痴 + 4 平民。第 1 天先进行警长竞选（上警→警上发言→退水→警下投票，平票 PK，再平票则警徽流失），之后才公布昨夜死讯；警长放逐投票计 1.5 票，并决定每天从警左还是警右开始发言（警长最后发言）；警长死亡时可将警徽移交给一名存活玩家或撕毁警徽；警上发言阶段狼人自爆则警徽流失并跳过当天白天，直接进入黑夜；其余规则同 12 人预女猎白。",
    },
    "12p_yunvlieshou_jz": {
        "id": "12p_yunvlieshou_jz",
        "name": "12 人局 · 预女猎守 · 警长",
        "subtitle": "四神四狼四民 · 守卫局带警长",
        "eyebrow": "12 人局 · 四神四狼四民 · 警长",
        "players": 12,
        "sheriff": True,
        "roles": {
            "wolf": 4,
            "seer": 1,
            "witch": 1,
            "hunter": 1,
            "guard": 1,
            "villager": 4,
        },
        "chips": ["预言家 · 每晚查验", "女巫 · 解药 / 毒药", "守卫 · 守护 / 同守同救", "警长 · 1.5 票 / 定顺序"],
        "rules_text": "12 人守卫局带警长：4 狼人 + 预言家、女巫、猎人、守卫 + 4 平民。第 1 天先进行警长竞选（上警→警上发言→退水→警下投票，平票 PK，再平票则警徽流失），之后才公布昨夜死讯；警长放逐投票计 1.5 票，并决定每天从警左还是警右开始发言（警长最后发言）；警长死亡时可将警徽移交给一名存活玩家或撕毁警徽；警上发言阶段狼人自爆则警徽流失并跳过当天白天，直接进入黑夜；守卫同守同救规则同 12 人预女猎守。",
    },
    "12p_langwang_shouwei_jz": {
        "id": "12p_langwang_shouwei_jz",
        "name": "12 人局 · 狼王守卫 · 警长",
        "subtitle": "四神四狼四民 · 狼王 + 守卫 + 警长",
        "eyebrow": "12 人局 · 三狼一狼王四神四民 · 警长",
        "players": 12,
        "sheriff": True,
        "roles": {
            "wolf": 3,
            "wolfking": 1,
            "seer": 1,
            "witch": 1,
            "hunter": 1,
            "guard": 1,
            "villager": 4,
        },
        "chips": ["预言家 · 每晚查验", "女巫 · 解药 / 毒药", "守卫 · 守护 / 同守同救", "狼王 · 放逐可开枪", "警长 · 1.5 票 / 定顺序"],
        "rules_text": "12 人进阶上警板：3 狼人 + 狼王 + 预言家、女巫、猎人、守卫 + 4 平民。第 1 天先进行警长竞选（上警→警上发言→退水→警下投票，平票 PK，再平票则警徽流失），之后才公布昨夜死讯；警长放逐投票计 1.5 票，并决定每天从警左还是警右开始发言（警长最后发言）；警长死亡时可将警徽移交给一名存活玩家或撕毁警徽；警上发言阶段狼人自爆则警徽流失并跳过当天白天，直接进入黑夜；狼王规则同 12 人狼王守卫。",
    },
}

DEFAULT_BOARD = "9p_yunvlie"

# 规则参数（集中放置，便于以后切换变体）
WITCH_SELF_SAVE_NIGHTS = 1      # 仅首夜可自救
WITCH_ONE_POTION_PER_NIGHT = True
HUNTER_CAN_SHOOT_WHEN_POISONED = False
ALLOW_WOLF_SELF_KILL = True     # 狼人可以选择自刀（袭击自己或狼队友）
EXPLODE_ENABLED = True          # 狼人白天发言阶段可以自爆（亮明身份出局，终止当天发言与投票，直接进入黑夜）
SHERIFF_ENABLED = True          # 版型 sheriff=True 时，第 1 天进行警长竞选（上警 / 警徽）
SHERIFF_VOTE_WEIGHT = 1.5       # 警长在放逐投票 / PK 投票中的票权
PK_ENABLED = True
MAX_SPEECH_CHARS = 200          # AI 单次发言输出上限（提示词按 60–150 字目标要求，超长截断）
MAX_HUMAN_SPEECH_CHARS = 600    # 人类玩家单次发言上限（V1/V2/XR 输入框与后端校验统一由 need.max / meta 下发）

CAUSE_NAMES = {
    "wolf": "被狼人袭击",
    "poison": "被女巫毒杀",
    "vote": "被投票放逐",
    "hunter": "被开枪带走",
    "explode": "自爆",
}


def role_name(role: str) -> str:
    return ROLES[role]["name"]


def camp_of(role: str) -> str:
    return ROLES[role]["camp"]


def is_wolf(role: str) -> bool:
    return role in WOLF_ROLES


def is_god(role: str) -> bool:
    return role in GOD_ROLES


def get_board(board_id: str | None) -> dict:
    return BOARDS[board_id or DEFAULT_BOARD]


def board_summary(board: dict) -> str:
    """给 AI 系统提示词用的一句话版型说明。"""
    roles = board["roles"]
    wolves = sum(c for r, c in roles.items() if is_wolf(r))
    wolf_extra = "、".join(f"{ROLES[r]['name']}{c}名" for r, c in roles.items() if is_wolf(r) and r != "wolf")
    gods = "、".join(ROLES[r]["name"] for r in roles if is_god(r))
    villagers = roles.get("villager", 0)
    wolf_part = f"{wolves} 名狼人" + (f"（含{wolf_extra}）" if wolf_extra else "")
    extra = []
    if "guard" in roles:
        extra.append("守卫每晚守护一人、不能连守同一人，同守同救会出局")
    if "idiot" in roles:
        extra.append("白痴被投票放逐时翻牌免死并失去投票权")
    if "wolfking" in roles:
        extra.append("狼王被放逐或被猎人带走时可以开枪")
    if ALLOW_WOLF_SELF_KILL:
        extra.append("狼人允许自刀（袭击狼队友或自己）")
    if EXPLODE_ENABLED:
        extra.append("狼人可在白天发言阶段自爆（亮明身份立即出局，当天剩余发言与投票终止，直接进入黑夜）")
    if board.get("sheriff"):
        extra.append(
            "本局有警长竞选（仅第 1 天，公布死讯前进行）：玩家可上警竞选，警上依次发言后可退水，"
            "警下玩家投票选出警长（平票 PK，再平票则警徽流失）；警长放逐投票计 1.5 票，"
            "并决定每天从警左还是警右开始发言（警长最后发言）；警长死亡时可移交警徽给一名存活玩家或撕毁警徽；"
            "警上发言阶段狼人自爆则警徽流失并跳过当天白天直接进入黑夜"
        )
    tail = ("；" + "；".join(extra)) if extra else ""
    return (
        f"本局为「{board['name']}」（{board['players']} 人）：{wolf_part}、{gods}、{villagers} 名平民；"
        f"屠边规则——狼人全部出局则好人胜，神职全灭或平民全灭则狼人胜。"
        f"白天所有存活玩家依次发言并投票放逐一人，平票进入 PK{tail}。"
    )


def check_winner(players: list[dict]) -> dict | None:
    """屠边胜负判定。

    players 中每项需包含 role 与 alive。先判狼人全灭（好人胜），再判神/民全灭（狼胜）。
    返回 None 表示游戏继续。
    """
    alive_roles = [p["role"] for p in players if p["alive"]]
    wolves = sum(1 for r in alive_roles if is_wolf(r))
    gods = sum(1 for r in alive_roles if is_god(r))
    villagers = sum(1 for r in alive_roles if r == "villager")

    if wolves == 0:
        return {"side": "good", "text": "好人阵营胜利", "reason": "所有狼人已出局"}
    if gods == 0:
        return {"side": "wolf", "text": "狼人阵营胜利", "reason": "所有神职已出局（屠神）"}
    if villagers == 0:
        return {"side": "wolf", "text": "狼人阵营胜利", "reason": "所有平民已出局（屠民）"}
    return None