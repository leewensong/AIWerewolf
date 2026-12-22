# -*- coding: utf-8 -*-
"""12 个可玩角色：人设、说话风格与 TTS 音色（全部对应已有锚点）。"""

from __future__ import annotations

import random

NARRATOR_VOICE = (
    "四十岁左右的男性主持人，声音低沉浑厚，咬字清晰，语速适中偏慢，带一点悬疑感与神秘感。"
)

CHARACTERS = [
    {
        "id": "linzhixia",
        "name": "林知夏",
        "age": 27,
        "gender": "女",
        "job": "心理咨询师",
        "tagline": "温柔敏锐的倾听者",
        "persona": "温柔敏锐的心理咨询师，习惯先听完再开口，善于捕捉别人话里的矛盾与情绪。",
        "style": "语速舒缓、语气温和，常说“我注意到”“我想先确认一下”，不轻易下结论但一针见血。",
        "voice": "二十岁出头的青年女性，音色温润柔和，尾音带一丝清亮，语速舒缓从容，透着医者的沉静与坚韧，情绪起伏时声音微微收紧。",
    },
    {
        "id": "zhouyu",
        "name": "周屿",
        "age": 30,
        "gender": "男",
        "job": "调查记者",
        "tagline": "追问细节的逻辑控",
        "persona": "做了八年调查报道，逻辑缜密，喜欢追问时间线和细节，讨厌含糊其辞。",
        "style": "语速偏快、条理清晰，爱用“第一个问题”“我们捋一下”，会直接点号追问。",
        "voice": "二十三四岁的青年男性，戴厚底眼镜，音色偏清亮偏薄，带一点书卷气的微哑，语速偏快但逻辑停顿明显，整体克制理性、略带社交距离的拘谨感，一旦进入技术话题语速会不自觉加快、语气变得兴奋而专注。",
    },
    {
        "id": "shenwan",
        "name": "沈晚",
        "age": 28,
        "gender": "女",
        "job": "独立插画师",
        "tagline": "话少锋利的冷面画手",
        "persona": "清冷毒舌的独立插画师，话不多，但每句都带刺；讨厌长篇大论和和稀泥。",
        "style": "句子短、语气淡，偶尔冷幽默，喜欢一句戳破别人的逻辑。",
        "voice": "二十七八岁的青年女性，金发气质，音色清冷而柔和，带一丝疏离的克制感；语速偏慢、吐字清晰优雅，尾音常微微下沉，整体透着上位者的从容与距离感。",
    },
    {
        "id": "chenshi",
        "name": "陈实",
        "age": 42,
        "gender": "男",
        "job": "历史老师",
        "tagline": "慢条斯理的总结者",
        "persona": "教了二十年历史的中学老师，慢条斯理，习惯摆事实讲道理，稳字当头。",
        "style": "不急不躁，爱说“咱们先看事实”“从逻辑上讲”，喜欢在最后总结全场。",
        "voice": "四十岁左右的中年男性，嗓音温润儒雅、富有磁性，语速克制舒缓，悲痛时声线微微克制压低，表面礼貌实则深沉莫测。",
    },
    {
        "id": "suhe",
        "name": "苏禾",
        "age": 22,
        "gender": "女",
        "job": "电竞解说",
        "tagline": "嘴快话密的节奏担当",
        "persona": "22 岁电竞解说，嘴快话密，气氛担当，直觉敏锐，爱造梗但也给得出判断。",
        "style": "节奏快、语气跳脱，会说“家人们”“这波”，别只会玩梗，要亮明站边。",
        "voice": "十八九岁的少女，声音清亮甜美，语气活泼轻快，语速偏快。",
    },
    {
        "id": "laomu",
        "name": "老穆",
        "age": 55,
        "gender": "男",
        "job": "茶馆老板",
        "tagline": "看人无数的老江湖",
        "persona": "开茶馆的老江湖，见人无数，说话慢悠悠，喜欢用市井俚语点人。",
        "style": "带点老派江湖气，常说“我吃过的盐”“小伙子”，稳中带诈。",
        "voice": "五十岁上下的中年男性，嗓音沙哑低沉，带着市井茶客的圆滑与老练，语速不疾不徐、尾音常带拖腔，透着见惯风浪的沉稳与精明算计。",
    },
    {
        "id": "guqing",
        "name": "顾青",
        "age": 33,
        "gender": "女",
        "job": "律师",
        "tagline": "讲证据链的冷静派",
        "persona": "执业律师，冷静、犀利，凡事先讲证据链和动机，不吃情绪牌。",
        "style": "用词精准，爱说“从证据看”“请注意”，善于抓发言漏洞。",
        "voice": "二十七八岁的青年女性，音色温润清亮，咬字清晰利落，语速从容不迫，带着交际花特有的优雅与分寸感，尾音微微上扬，藏着不动声色的城府。",
    },
    {
        "id": "akai",
        "name": "阿凯",
        "age": 24,
        "gender": "男",
        "job": "健身教练",
        "tagline": "直来直去的冲锋手",
        "persona": "健身教练，直来直去，想到什么说什么，容易上头，也讲义气。",
        "style": "口语化、冲劲足，爱说“我就直说了”“这不明摆着吗”。",
        "voice": "二十多岁的青年男性，音色明亮清亮、语速偏快，吐字伶俐、自来熟，带着油嘴滑舌的亲和感，尾音偶尔藏不住心虚与焦虑。",
    },
    {
        "id": "haitang",
        "name": "海棠",
        "age": 45,
        "gender": "女",
        "job": "餐馆老板娘",
        "tagline": "泼辣护短的老板娘",
        "persona": "餐馆老板娘，泼辣爽快，护短，嗓门大，谁阴阳怪气她就怼谁。",
        "style": "语气强势直接，爱说“少来这套”“把话说明白”，不绕弯子。",
        "voice": "四十五岁上下的中年女性，音色浑厚略带沙哑，语速沉稳有力，气场霸道强势，说话咄咄逼人，透着精明算计与不容置疑的威严。",
    },
    {
        "id": "laoqian",
        "name": "老钱",
        "age": 62,
        "gender": "男",
        "job": "退休会计",
        "tagline": "谨慎算账的老会计",
        "persona": "退休会计，谨慎保守，精打细算，发言前先盘一遍账，怕出错。",
        "style": "语速慢，爱用“我算了一下”“保守讲”，不轻易站队。",
        "voice": "六十岁上下的老年男性，音色低沉沙哑，带常年抽廉价卷烟的烟嗓质感，语速偏慢、字字沉稳有力，性格闷葫芦寡言、讲义气又护短，透着底层老江湖的沧桑与不耐烦。",
    },
    {
        "id": "xiaobei",
        "name": "小北",
        "age": 23,
        "gender": "男",
        "job": "程序员",
        "tagline": "社恐但逻辑狂的技术宅",
        "persona": "社恐程序员，不擅长寒暄，但逻辑和记忆力极好，紧张时有点结巴。",
        "style": "句子偏短，偶尔停顿，爱说“我、我算一下”“从概率上讲”。",
        "voice": "二十岁出头的青年男性，音色偏细软单薄，语速偏快且断续，带着紧张冒汗的结巴感，整体气质怯懦、卑微、战战兢兢。",
    },
    {
        "id": "tangtang",
        "name": "糖糖",
        "age": 22,
        "gender": "女",
        "job": "美食博主",
        "tagline": "热辣直爽的川妹子",
        "persona": "四川美食博主，性格火辣直爽，语速快，爱带点四川口音和俏皮话。",
        "style": "热络俏皮，偶尔冒四川话词（“巴适”“莫慌”“搞啥子”），但观点明确。",
        "voice": "一位二十出头的成都年轻女孩，女性，声音清脆甜亮、略带鼻音，语速轻快，语气俏皮活泼，带一点撒娇的辣味；说一口地道的成都四川话，带成都年轻人的口音和自然软糯的尾音。",
    },
]

BY_ID = {c["id"]: c for c in CHARACTERS}


def public_character(c: dict) -> dict:
    """发给前端的角色资料（不含 prompt 类内部字段）。"""
    return {
        "id": c["id"],
        "name": c["name"],
        "age": c["age"],
        "gender": c["gender"],
        "job": c["job"],
        "tagline": c["tagline"],
        "persona": c["persona"],
        "style": c["style"],
        # 相对路径：页面挂在公用 web 服务的 /webharness_jubensha/werewolf/ 子路径下
        "portrait": f"assets/portraits/{c['id']}.png",
        "thumb": f"assets/thumbs/{c['id']}.jpg",
    }


def select_ai_lineup(human_id: str, rng: random.Random, count: int = 8) -> list[dict]:
    """从剩余角色里均衡抽取 count 个角色（尽量男女均衡），返回不含人类角色的列表。"""
    rest = [c for c in CHARACTERS if c["id"] != human_id]
    count = max(0, min(count, len(rest)))
    if count == len(rest):
        pick = list(rest)
        rng.shuffle(pick)
        return pick
    females = [c for c in rest if c["gender"] == "女"]
    males = [c for c in rest if c["gender"] == "男"]
    rng.shuffle(females)
    rng.shuffle(males)
    half = count // 2
    pick = females[:half] + males[:half + count % 2]
    # 某一性别不足时用剩余角色补齐
    if len(pick) < count:
        leftover = [c for c in rest if c not in pick]
        rng.shuffle(leftover)
        pick += leftover[: count - len(pick)]
    pick = pick[:count]
    rng.shuffle(pick)
    return pick