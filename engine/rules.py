# -*- coding: utf-8 -*-
"""规则配置与基础判定：9 人局「预女猎」屠边。"""

from __future__ import annotations

ROLES = {
    "wolf": {
        "name": "狼人",
        "camp": "wolf",
        "short": "每晚与队友共同袭击一名玩家",
        "desc": "狼人阵营。每晚与狼队友共同选择一名存活玩家袭击；白天要伪装成好人。",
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
    "villager": {
        "name": "平民",
        "camp": "good",
        "short": "没有技能，靠发言和投票找狼",
        "desc": "好人阵营。没有夜间技能，依靠白天的发言与投票找出狼人。",
    },
}

# 首期板子。后续扩展 12 人局、守卫/白痴/警长等只需新增一条配置。
BOARDS = {
    "9p_yunvlie": {
        "id": "9p_yunvlie",
        "name": "9 人局 · 预女猎",
        "subtitle": "三神三狼三民 · 屠边",
        "players": 9,
        "roles": {
            "wolf": 3,
            "seer": 1,
            "witch": 1,
            "hunter": 1,
            "villager": 3,
        },
        "rules_text": "女巫：仅首夜可自救，每晚最多用一瓶药，解药用后不再得知刀口；猎人：被毒不能开枪；平票进入 PK。",
    }
}

DEFAULT_BOARD = "9p_yunvlie"

# 规则参数（集中放置，便于以后切换变体）
WITCH_SELF_SAVE_NIGHTS = 1      # 仅首夜可自救
WITCH_ONE_POTION_PER_NIGHT = True
HUNTER_CAN_SHOOT_WHEN_POISONED = False
PK_ENABLED = True
MAX_SPEECH_CHARS = 200


def role_name(role: str) -> str:
    return ROLES[role]["name"]


def camp_of(role: str) -> str:
    return ROLES[role]["camp"]


def check_winner(players: list[dict]) -> dict | None:
    """屠边胜负判定。

    players 中每项需包含 role 与 alive。先判狼人全灭（好人胜），再判神/民全灭（狼胜）。
    返回 None 表示游戏继续。
    """
    alive_roles = [p["role"] for p in players if p["alive"]]
    wolves = sum(1 for r in alive_roles if r == "wolf")
    gods = sum(1 for r in alive_roles if r in ("seer", "witch", "hunter"))
    villagers = sum(1 for r in alive_roles if r == "villager")

    if wolves == 0:
        return {"side": "good", "text": "好人阵营胜利", "reason": "所有狼人已出局"}
    if gods == 0:
        return {"side": "wolf", "text": "狼人阵营胜利", "reason": "所有神职已出局（屠神）"}
    if villagers == 0:
        return {"side": "wolf", "text": "狼人阵营胜利", "reason": "所有平民已出局（屠民）"}
    return None