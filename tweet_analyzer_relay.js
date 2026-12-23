/* 投稿・ユーザー情報抽出(新クライアント向け React Relay対応) */

(function () {
  //新しいクライアント上で動作させているかを検出する
  const isNewClient = Object.keys(document.querySelector('html').dataset).some(key => ['appEnv', 'appVersion'].includes(key));
  if (!isNewClient) {
    console.log("Use old client");
    return;
  }
  console.log("CSLT Relay Analyze Script is Working!");

  //ユーザーに本モードで動作していることを通知(実装完了後に削除する)
  setCompatibleModeUserMessage();

  /* React Relay Environment 取得 */

  //Relay Environmentキャッシュ
  let _env = null;

  //ツイートのliに付いているkeyのプレフィックス
  //1つのliに複数ツイートがある場合(会話など)はattachTweetInfo側で1件ずつ処理する
  const TWEET_KEY_PREFIXES = [
    "tweet-",
    "promoted-tweet-",
    "conversationthread-",
    "tweetdetailrelatedtweets-",
  ];

  //ReactFiberを取得する
  function getFiber(element) {
    const key = Object.keys(element).find((k) => k.startsWith("__reactFiber$"));
    return key ? element[key] : null;
  }

  //Fiberの中からRelay Environmentを取得する
  function findRelayEnv(obj, depth = 0, visited = new WeakSet()) {
    //深さ6超え、または循環参照なら打ち切る
    if (!obj || typeof obj !== "object" || depth > 6 || visited.has(obj))
      return null;

    visited.add(obj);

    //getStoreとlookupを持っていればRelay Environmentとして返す
    if (typeof obj.getStore === "function" && typeof obj.lookup === "function")
      return obj;

    for (const key of Object.keys(obj)) {
      try {
        //子プロパティを再帰で探す
        const found = findRelayEnv(obj[key], depth + 1, visited);
        if (found) return found;
      } catch { }
    }
    return null;
  }

  //Relay Environmentを取得する
  function getRelayEnv() {
    //キャッシュ済みならそのまま返す
    if (_env) return _env;

    //Fiberを探る対象の要素
    const rootTargets = [
      document.querySelector("main"),
      document.getElementById("react-root"),
      document.body,
    ];

    for (const target of rootTargets) {
      if (!target) continue;

      //DOM要素からFiberを取得
      let fiberNode = getFiber(target);

      while (fiberNode) {
        //props/state/インスタンスの中を探す
        for (const propsSource of [
          fiberNode.memoizedProps,
          fiberNode.memoizedState,
          fiberNode.stateNode,
        ]) {
          const found = findRelayEnv(propsSource);

          //見つかったらキャッシュして返す
          if (found) {
            _env = found;
            return found;
          }
        }

        //親Fiberへ遡る
        fiberNode = fiberNode.return;
      }
    }
    //見つからなければnullを返す
    return null;
  }

  /* React Relay クエリ参照 */

  //refのIDでRelayストアからレコードを探す
  //参照は{__ref: ID}の形で入っている
  function get(src, ref) {
    //refが無ければそのまま返す
    if (!ref) return ref;

    //__refがあればストアから探す
    if (ref.__ref) {
      const resolved = src.get(ref.__ref);

      if (resolved) return resolved;

      return null;
    }

    //参照でなければそのまま返す
    return ref;
  }

  //複数の参照({__refs: [...]})をまとめて探す
  function getRefs(src, field) {
    //fieldが無いか、__refsが配列でなければ空配列を返す
    if (!field || !Array.isArray(field.__refs)) return [];

    //存在するものだけ返す
    const results = [];
    for (const id of field.__refs) {
      const record = src.get(id);

      if (record) results.push(record);
    }

    return results;
  }

  //Relay EnvironmentのStoreからRecordSourceを取得する
  function getSource() {
    const store = _env.getStore();
    return store.getSource();
  }

  /* 便利関数 */

  //Unix時間(ミリ秒)をUTC文字列に変換する
  function msToUTC(ms) {
    if (!ms) return null;

    return new Date(ms).toUTCString();
  }

  //Relay内部のキー(__id、__typename、$r:など)を除いたオブジェクトを作る
  function plainRecord(record) {
    if (!record || typeof record !== "object") return record;

    const plain = {};
    for (const key of Object.keys(record)) {
      if (key.startsWith("__") || key.startsWith("$r:")) continue;
      plain[key] = record[key];
    }
    return plain;
  }

  //画像URLを取得(レコードによってキー名が違う)
  function getImgUrl(image) {
    if (!image) {
      return null;
    }
    if (image.image_url) {
      return image.image_url;
    }
    if (image.url) {
      return image.url;
    }
    if (image.image_url_https) {
      return image.image_url_https;
    }
    return null;
  }

  /* センシティブ情報レコード取得 */

  //添付メディアの閲覧注意警告の有無からセンシティブ判定する
  function isSensitive(src, rec) {
    const medias = getRefs(src, rec.media_entities2);
    for (let i = 0; i < medias.length; i++) {
      const media = medias[i];
      //警告レコードを取得
      let warning = get(src, media.sensitive_media_warning);

      //参照でない場合はそのまま
      if (!warning) {
        warning = media.sensitive_media_warning;
      }
      if (!warning) continue;

      //どれかの警告フラグが立っていればセンシティブとする
      if (warning.adult_content) return true;
      if (warning.graphic_violence) return true;
      if (warning.other) return true;
    }
    return false;
  }

  /* Card周りのオブジェクト取得 */

  function buildCardInfo(src, cardRef) {
    //カード情報レコードを取得
    const card = get(src, cardRef);
    if (!card) return { tw_card_obj: null, tw_card_unified_obj: null };

    //legacyフィールド内を探す
    const legacy = get(src, card.legacy);
    if (!legacy) return { tw_card_obj: null, tw_card_unified_obj: null };

    //binding_valuesをkey: valueのオブジェクトにする
    const bindings = {};
    const bindingList = getRefs(src, legacy.binding_values);
    for (let i = 0; i < bindingList.length; i++) {
      const binding = bindingList[i];

      //valueレコードを取得する
      let value = get(src, binding.value);
      if (!value) {
        value = binding.value;
      }

      //キーか値が無ければスキップ
      if (!value) continue;
      if (!binding.key) continue;

      if (value.type === "IMAGE") {
        //画像はさらにvalueレコードを取得する
        let imageValue = get(src, value.image_value);
        if (!imageValue) {
          imageValue = value.image_value;
        }
        bindings[binding.key] = imageValue;
      } else {
        //画像以外はstring_value、boolean_valueの順に見る
        if (value.string_value !== undefined && value.string_value !== null) {
          bindings[binding.key] = value.string_value;
        } else if (
          value.boolean_value !== undefined &&
          value.boolean_value !== null
        ) {
          bindings[binding.key] = value.boolean_value;
        } else {
          bindings[binding.key] = value;
        }
      }
    }

    //TwitterCard周りの情報を取得
    let tw_card_obj = null;
    if (bindings) {
      tw_card_obj = {
        domain: bindings.domain ?? null,
        card_url: bindings.card_url ?? null,
        description: bindings.description ?? null,
      };
    }

    //unified_card周りの情報を取得
    let tw_card_unified_obj = null;
    if (bindings.unified_card) {
      const unifiedCardValue = bindings.unified_card;
      //文字列ならJSONパース、オブジェクトならそのまま
      if (typeof unifiedCardValue === "string") {
        try {
          tw_card_unified_obj = JSON.parse(unifiedCardValue);
        } catch (e) {
          //壊れたJSONが来ている場合は握りつぶす
        }
      } else {
        tw_card_unified_obj = unifiedCardValue;
      }
    }

    return {
      tw_card_obj: tw_card_obj,
      tw_card_unified_obj: tw_card_unified_obj,
    };
  }

  /* 動画情報を抽出 */

  //動画・GIFの情報を取得(無ければnull)
  function buildVideoInfo(src, mediaEntities) {
    const mediaList = getRefs(src, mediaEntities);
    if (mediaList.length === 0) return null;

    const result = [];
    for (let i = 0; i < mediaList.length; i++) {
      const media = mediaList[i];
      //動画メタ情報レコードを取得
      let videoInfo = get(src, media.video_info);
      if (!videoInfo) {
        videoInfo = media.video_info;
      }
      let type = media.type;

      if (type === "video" && videoInfo) {
        //動画の投稿元ユーザー情報を取得する
        let sourceUser = null;
        //動画の作成元ユーザー情報レコードを取得
        const sourceUserResults = get(src, media.source_user_results);
        const sourceUserRecord = sourceUserResults ? get(src, sourceUserResults.result) : null;

        //ユーザー情報のレコードも取得してまとめる
        if (sourceUserRecord) {
          const sourceUserCore = get(src, sourceUserRecord.core);
          const sourceUserBio = get(src, sourceUserRecord.profile_bio);
          const sourceUserVerification = get(
            src,
            sourceUserRecord.verification,
          );
          const sourceUserLocation = get(src, sourceUserRecord.location);
          sourceUser = {
            user_data: {
              name: sourceUserCore ? sourceUserCore.name : null,
              description: sourceUserBio ? sourceUserBio.description : null,
              user_id: sourceUserRecord.rest_id,
              scr_name: sourceUserCore ? sourceUserCore.screen_name : null,
              all_tweet_count: null,
              is_blue:
                sourceUserVerification &&
                  sourceUserVerification.is_blue_verified
                  ? true
                  : false,
              location: sourceUserLocation
                ? sourceUserLocation.location
                : null,
              account_create_date: null,
            },
          };
        }

        //解像度情報などを取得
        const variants = getRefs(src, videoInfo.variants);

        //最後の要素を採用する
        const bestVariant =
          variants.length > 0 ? variants[variants.length - 1] : null;

        result.push({
          type: "video",
          duration_ms: videoInfo.duration_millis,
          video_raw: plainRecord(bestVariant),
          video_source_user_info: sourceUser,
        });
      } else if (type === "animated_gif") {
        //GIFの情報を取得
        let gifVariants = [];
        if (videoInfo) {
          gifVariants = getRefs(src, videoInfo.variants);
        }
        //最後の要素を採用する(動画と同じ並びのはず)
        const bestGifVariant =
          gifVariants.length > 0 ? gifVariants[gifVariants.length - 1] : null;

        result.push({
          type: "animated_gif",
          duration_ms: null,
          video_raw: plainRecord(bestGifVariant),
          video_source_user_info: null,
        });
      }
    }

    if (result.length === 0) {
      return null;
    }
    return result;
  }

  /* ユーザー情報周りのオブジェクト取得 */

  //Userレコードと、CSLT用のユーザー情報を取得
  function extractUser(src, rec, userRef) {
    //ユーザー情報全体のレコードを取得
    const resolvedUserRef = get(src, userRef);
    let userResults = null;
    if (resolvedUserRef && resolvedUserRef.user_results) {
      userResults = get(src, resolvedUserRef.user_results);
    }

    //Userレコード本体を取得
    let userRecord = null;
    if (userResults && userResults.result) {
      userRecord = get(src, userResults.result);
    }

    //ユーザーが見つからなければnullで返す
    if (!userRecord) return { user: null, userData: null };

    /* 各サブフィールドのレコードを取得 */

    //名前/screen_name/作成日時
    const core = get(src, userRecord.core);

    //認証バッジ情報
    const verification = get(src, userRecord.verification);

    //ユーザー設定ロケーション
    const location = get(src, userRecord.location);

    //自己紹介文
    const bio = get(src, userRecord.profile_bio);

    //ツイート数
    const tweetCounts = get(src, userRecord.tweet_counts);

    //フォロー/フォロワー数
    const relationshipCounts = get(src, userRecord.relationship_counts);

    //鍵アカウント情報
    const privacy = get(src, userRecord.privacy);

    //ログインユーザーとの関係(フォローやブロック状態など)
    const perspectives = get(src, userRecord.relationship_perspectives);

    //アイコン画像URLを取得
    const avatarRef = get(src, userRecord.avatar);
    const profileImageUrl = getImgUrl(avatarRef);

    //ヘッダー画像URLを取得
    const bannerRef = get(src, userRecord.banner);
    const profileBannerUrl = getImgUrl(bannerRef);

    //CSLTで扱えるユーザーオブジェクトにまとめる
    const userData = {
      //ストアには画面ごとに必要な項目しか入っていないので、無い項目はnullにする
      name: core && core.name !== undefined ? core.name : null,
      description: bio && bio.description !== undefined ? bio.description : null,
      user_id: userRecord.rest_id,
      scr_name: core && core.screen_name !== undefined ? core.screen_name : null,
      all_tweet_count:
        tweetCounts && tweetCounts.tweets !== undefined
          ? tweetCounts.tweets
          : null,
      is_blue: verification && verification.is_blue_verified ? true : false,
      location:
        location && location.location !== undefined ? location.location : null,
      account_create_date: core ? msToUTC(core.created_at_ms) : null,
      possibly_sensitive:
        userRecord.possibly_sensitive !== undefined
          ? userRecord.possibly_sensitive
          : null,
      protected: privacy && privacy.protected ? true : false,
      followers_count:
        relationshipCounts && relationshipCounts.followers !== undefined
          ? relationshipCounts.followers
          : null,
      friends_count:
        relationshipCounts && relationshipCounts.following !== undefined
          ? relationshipCounts.following
          : null,
      profile_image_url_https: profileImageUrl,
      profile_banner_url: profileBannerUrl,
      //ブロック状態(blocked_byが無ければnull)
      blocked_by:
        perspectives && perspectives.blocked_by !== undefined
          ? perspectives.blocked_by
          : null,
      //フォロー中か(is_followingが無ければrelationship_perspectives.followingを使う)
      following:
        userRecord.is_following !== undefined
          ? userRecord.is_following
          : perspectives && perspectives.following !== undefined
            ? perspectives.following
            : null,
    };

    return {
      user: userRecord,
      userData: userData,
    };
  }

  /* 報告用JSON生成 */

  //投稿の報告用JSONを組み立てる
  //%cslt_random_uuid%は報告時にCSLT側で置き換える
  function buildReportJson(
    rec,
    userId,
    screenName,
    permalink,
    isMedia,
    isPromoted,
  ) {
    const requestedVariant = {
      client_app_id: "3033300",
      client_location: "tweet:conversation_descendants:tweet",
      client_referer: permalink || "",
      is_media: isMedia,
      is_promoted: isPromoted,
      report_flow_id: "%cslt_random_uuid%",
      reported_tweet_id: rec.rest_id,
      reported_user_id: userId,
      source: "reporttweet",
    };

    //requested_variantは文字列にして入れる
    const payload = {
      input_flow_data: {
        requested_variant: JSON.stringify(requestedVariant),
        flow_context: {
          debug_overrides: {},
          start_location: {
            location: "tweet",
            tweet: { tweet_id: rec.rest_id },
          },
        },
      },
    };
    return JSON.stringify(payload);
  }

  //コミュニティ画面のツイートの報告用パラメータを組み立てる(JSONではなくクエリ文字列)
  function buildCommunityReportParam(rec, userId) {
    return `client_location=community:ranked:suggest_community_tweet&client_referer=${location.pathname}&client_app_id=3033300&source=reporttweet&report_flow_id=%cslt_random_uuid%&reported_user_id=${userId}&reported_tweet_id=${rec.rest_id}&initiated_in_app=1&lang=ja`;
  }

  //ユーザーの報告用JSONを組み立てる
  function buildUserReportJson(userId, screenName) {
    const requestedVariant = {
      client_app_id: "3033300",
      client_location: "profile:header:",
      client_referer: `/${screenName}`,
      is_media: false,
      is_promoted: false,
      report_flow_id: "%cslt_random_uuid%",
      reported_user_id: userId,
      source: "reportprofile",
    };
    const payload = {
      input_flow_data: {
        requested_variant: JSON.stringify(requestedVariant),
        flow_context: {
          debug_overrides: {},
          start_location: {
            location: "profile",
            profile: { profile_id: userId },
          },
        },
      },
    };
    return JSON.stringify(payload);
  }

  /* 投稿情報取得 */

  //Tweetレコードを旧クライアントの形式に変換
  function toLegacyFormat(src, rec) {
    if (!rec) return null;

    //ツイート詳細レコードを取得
    let details = get(src, rec.details);
    if (!details) {
      details = {};
    }

    //ユーザー情報を取り出す
    const extracted = extractUser(src, rec, rec.core);
    const user = extracted.user;
    const userData = extracted.userData;

    //本文テキスト取得
    //長文ツイート(note_tweet)があればそちらを使う
    let text = details.full_text;
    const note = get(src, rec.note_tweet);
    if (note) {
      const noteResults = get(src, note.note_tweet_results);
      if (noteResults && noteResults.result) {
        const noteData = get(src, noteResults.result);
        if (noteData && noteData.text) {
          text = noteData.text;
        }
      }
    }

    //TwitterCardなどの情報を取得
    const cardInfo = buildCardInfo(src, rec.card);

    //本文中のURL一覧を取得
    const urls = getRefs(src, rec.url_entities);

    //引用の情報を取得
    let quoted_obj = null;
    if (rec.quoted_tweet_results) {
      const quotedTweetResults = get(src, rec.quoted_tweet_results);
      let quotedResult = null;
      if (quotedTweetResults) {
        quotedResult = get(src, quotedTweetResults.result);
      }

      //可視性の制限付きなら、tweetフィールドの中の本体を使う
      let quotedTweet = quotedResult;
      if (
        quotedResult &&
        quotedResult.__typename === "TweetWithVisibilityResults"
      ) {
        quotedTweet = get(src, quotedResult.tweet);
      }

      //引用も同じ関数で変換する
      if (quotedTweet && quotedTweet.__typename === "Tweet") {
        const quotedInfo = toLegacyFormat(src, quotedTweet);
        if (quotedInfo) {
          quoted_obj = {
            text: quotedInfo.text,
            mentions: quotedInfo.mentions,
            possibly_sensitive: quotedInfo.possibly_sensitive,
            possibly_sensitive_editable: quotedInfo.possibly_sensitive_editable,
            quoted_urls: quotedInfo.attached_urls,
            tweet_lang: quotedInfo.tweet_lang,
            content_disclosure: quotedInfo.content_disclosure,
            user_data: quotedInfo.user_data,
          };
        }
      }
    }

    //メディア添付があるか
    const isMedia = getRefs(src, rec.media_entities2).length > 0;

    //ツイートの言語
    const legacy = get(src, rec.legacy);

    //投稿本体のセンシティブ指定(項目が無い投稿はnull)
    const sensitiveFlag = typeof legacy?.possibly_sensitive === "boolean" ? legacy.possibly_sensitive : null;

    //返信先のユーザー情報
    let inReplyUserData = null;
    if (rec.reply_to_user_results) {
      const replyUser = extractUser(src, rec, {
        user_results: rec.reply_to_user_results,
      }).userData;
      if (replyUser) {
        inReplyUserData = {
          name: replyUser.name,
          user_id: replyUser.user_id,
          scr_name: replyUser.scr_name,
          all_tweet_count: replyUser.all_tweet_count,
          is_blue: replyUser.is_blue,
          location: replyUser.location,
          account_create_date: replyUser.account_create_date,
        };
      }
    }

    //広告判定(promoted_metadataと、promoted-tweet-のkeyから集めたIDで判定)
    const isPromoted = promotedSet.has(rec.rest_id);

    //コミュニティ画面判定
    const isCommunityPage = location.pathname.startsWith("/i/communities/");

    //ツイートへのパーマリンク
    let permalink = null;
    if (userData) {
      permalink = `/${userData.scr_name}/status/${rec.rest_id}`;
    }

    //報告用のユーザー情報
    const reportUserId = userData && userData.user_id ? userData.user_id : "";
    const reportScreenName =
      userData && userData.scr_name ? userData.scr_name : "";

    //開示情報(AI生成・有料プロモーション)
    //下の階層はRelay参照なので取り出しておく
    let contentDisclosure = null;
    const disclosureRecord = get(src, rec.content_disclosure);
    if (disclosureRecord) {
      contentDisclosure = {
        ai_generated_disclosure: plainRecord(get(src, disclosureRecord.ai_generated_disclosure)),
        advertising_disclosure: plainRecord(get(src, disclosureRecord.advertising_disclosure)),
      };
    }

    return {
      //今開いているツイート詳細のツイート自身か
      is_root_tweet: permalink === location.pathname,

      //メンションの一覧
      mentions: getRefs(src, rec.mention_entities).map((mention) => ({
        ...plainRecord(mention),
        name: null,
      })),
      text: text,
      tweet_id: rec.rest_id,
      tweet_client: null, //ツイート元のクライアント情報は取得不能になったのでnull
      is_reply: rec.reply_to_results ? true : false,
      is_user_data_only: false,
      tweet_lang: legacy && legacy.lang ? legacy.lang : null,
      is_promoted: isPromoted,
      grok_share_attachment: rec.grok_share_attachment
        ? rec.grok_share_attachment
        : null,
      content_disclosure: contentDisclosure,
      //投稿本体の指定を使い、無い場合はメディアの警告フラグから判定する
      possibly_sensitive: sensitiveFlag ?? isSensitive(src, rec),
      //新クライアントには編集可否の項目が見当たらないので、センシティブ指定の項目がある投稿を編集可とする
      possibly_sensitive_editable: sensitiveFlag !== null,
      user_data: userData,
      in_reply_user_data: inReplyUserData,
      tweet_video_info: buildVideoInfo(src, rec.media_entities2),
      //コミュニティ画面では旧クライアントと同じくreport_jsonの代わりにreport_paramを使う
      report_json: isCommunityPage
        ? null
        : buildReportJson(
          rec,
          reportUserId,
          reportScreenName,
          permalink,
          isMedia,
          isPromoted,
        ),
      ...(isCommunityPage && {
        report_param: buildCommunityReportParam(rec, reportUserId),
      }),
      user_report_json: buildUserReportJson(reportUserId, reportScreenName),
      quoted_obj: quoted_obj,
      tw_card_obj: cardInfo.tw_card_obj,
      tw_card_unified_obj: cardInfo.tw_card_unified_obj,
      //本文中のURLの一覧(Relay内部のキーは除く)
      attached_urls: urls.length > 0 ? urls.map(plainRecord) : null,
    };
  }

  /* ユーザー情報単体を取得(フォロー・フォロワー欄、通知、ユーザーページのヘッダーで使用) */
  //Userレコードからユーザー情報だけのオブジェクトを作る
  function toUserOnlyFormat(src, userRec) {
    if (!userRec) return null;

    const userData = extractUser(src, null, {
      user_results: { result: userRec },
    }).userData;
    if (!userData) return null;

    //ユーザーID・スクリーンネームが取れなければ空文字にする
    const userId = userData.user_id ? userData.user_id : "";
    const screenName = userData.scr_name ? userData.scr_name : "";

    return {
      is_reply: false,
      is_user_data_only: true,
      user_data: userData,
      report_json: null,
      user_report_json: buildUserReportJson(userId, screenName),
    };
  }

  /* プロモーションの投稿のIDを収集する */
  const promotedSet = new Set();

  //ツイート再探索の負荷軽減用のキャッシュ
  const _scopedTweetResults = new Map();

  //見つからなかったツイートとその時刻を記録しておく
  const _lookupMissAt = new Map();

  //promoted_metadataを持つレコードからプロモツイートのIDを集める
  function collectPromotedIds() {
    if (!_env) return;
    const src = getSource();

    //ストア内の全レコードIDを取得する
    let ids;
    if (src.getRecordIDs) {
      ids = src.getRecordIDs();
    } else {
      ids = Object.keys(src.toJSON());
    }

    for (let i = 0; i < ids.length; i++) {
      const rec = src.get(ids[i]);
      if (!rec) continue;
      if (!rec.promoted_metadata) continue;

      //promoted_metadataを持つレコードからツイートIDを辿る
      const tweetResults = get(src, rec.tweet_results);
      if (!tweetResults) continue;

      const tweetRecord = get(src, tweetResults.result);
      //TweetResultsのrest_idを優先する
      const restId = tweetResults.rest_id ?? tweetRecord?.rest_id;
      if (restId) {
        promotedSet.add(restId);
      }
    }
  }

  //ツイートIDからストアのレコードを探して、旧形式の情報オブジェクトを返す
  function lookupTweet(tweetId) {
    if (!_env) return null;

    //直近1秒以内に見つからなかったツイートは探し直さない
    const missedAt = _lookupMissAt.get(tweetId);
    if (missedAt && Date.now() - missedAt < 1000) return null;

    try {
      const src = getSource();

      //TweetResultsからツイートレコードを探す
      let tweetResults = src.get("TweetResults:" + tweetId);
      if (!tweetResults) {
        //見つからなければ「〜:TweetResults:ID」の形のIDを探す
        let scopedId = _scopedTweetResults.get(tweetId);

        //キャッシュしたIDがストアから消えていたら探し直す
        if (scopedId && !src.get(scopedId)) {
          _scopedTweetResults.delete(tweetId);
          scopedId = null;
        }
        if (!scopedId) {
          scopedId = src
            .getRecordIDs()
            .find((recordId) => recordId.endsWith(":TweetResults:" + tweetId));
          if (scopedId) _scopedTweetResults.set(tweetId, scopedId);
        }
        tweetResults = scopedId ? src.get(scopedId) : null;
      }
      //広告のツイートにはTweetResultsが無いので、TweetのIDをbase64にしたIDで直接探す
      let rec = tweetResults
        ? get(src, tweetResults.result)
        : src.get(btoa("Tweet:" + tweetId));
      if (!tweetResults && !rec) {
        _lookupMissAt.set(tweetId, Date.now());
        return null;
      }

      //可視性の制限がかかったツイート(TweetWithVisibilityResults)は中の本体を使う
      if (rec && rec.__typename === "TweetWithVisibilityResults") {
        rec = get(src, rec.tweet);
      }
      if (!rec) return null;
      if (rec.__typename !== "Tweet") return null;

      return toLegacyFormat(src, rec);
    } catch (e) {
      //取得失敗は無視する
    }
    return null;
  }

  /* DOMからしか取れない情報を取得 */

  //liのkeyを取り出す(data-key属性があればそれを使って、存在しなければReactのkeyを使う)
  function getEntryKey(element) {
    const dataKey = element.getAttribute("data-key");
    if (dataKey) return dataKey;

    return getFiber(element)?.memoizedProps?.children?.key ?? null;
  }

  //liのkeyからツイートIDを取り出す
  function getTweetId(element) {
    const key = getEntryKey(element);
    if (!key) return null;

    const prefix = TWEET_KEY_PREFIXES.find((p) => key.startsWith(p));
    if (!prefix) return null;

    return key.slice(prefix.length).match(/^\d+/)?.[0] ?? null;
  }

  /* ログインユーザー情報を取得 */
  //undefinedは未解決、nullは取得できなかった
  let _myScreenName;
  let _myUserId;

  function resolveLoginIdentity() {
    //解決済みなら何もしない
    if (_myUserId) return;

    //client:rootのviewer_v2からログインユーザーを取得する
    try {
      const src = getSource();
      const root = src.get("client:root");
      const viewerKey = root
        ? Object.keys(root).find(
          (key) =>
            key.startsWith("viewer_v2(") && key.includes("UserSelfViewOnly"),
        )
        : null;
      const viewer = viewerKey ? get(src, root[viewerKey]) : null;
      const userResults = viewer ? get(src, viewer.user_results) : null;
      const userRecord = userResults ? get(src, userResults.result) : null;
      if (userRecord) {
        _myUserId = userRecord.rest_id ?? null;
        const core = get(src, userRecord.core);
        _myScreenName = core && core.screen_name ? core.screen_name : null;
      }
    } catch (e) {
      //取得失敗は無視する
    }
    if (_myUserId) return;

    //ストアから取れなかった場合は、cookieからユーザーIDだけ取得する
    try {
      const cookieMatch = document.cookie.match(/twid=u%3D(\d+)/);
      if (cookieMatch) {
        _myUserId = cookieMatch[1];
      }
    } catch (e) {
      //取得失敗は無視する
    }
  }

  //自分のツイートか判定する
  function isOwnTweet(userData) {
    resolveLoginIdentity();
    //screen_nameが一致するかで判定する
    if (_myScreenName && userData && userData.scr_name === _myScreenName) {
      return true;
    }
    //screen_nameが取れなかった場合はuser_idで判定する
    if (_myUserId && userData && userData.user_id === _myUserId) {
      return true;
    }
    return false;
  }

  //投稿などのデータをJSON文字列で属性に埋め込む
  function attachTweetInfoJson(element, info) {
    element.setAttribute("cslt_tweet_info", JSON.stringify(info));

    //フォロー中フラグ
    if (info.user_data && info.user_data.following) {
      element.setAttribute("cslt_tweet_info_following_flag", "true");
    }
    //自分のツイートフラグ
    if (isOwnTweet(info.user_data)) {
      element.setAttribute("cslt_tweet_info_mytweet_flag", "true");
    }
    //Blueバッジフラグ
    if (info.user_data && info.user_data.is_blue) {
      element.setAttribute("cslt_tweet_info_isblue_flag", "true");
    }
  }

  //CSLTが投稿の中に差し込む要素
  const INSERTED_ELEMENT_SELECTOR =
    "[cslt_report_btn], .cslt_report_icon_notification_wrap, .cslt_report_icon_tweetmore_wrap, .cslt_tweetdata_copy, .cslt_copy_filter, .cslt_spam_link_found";

  //Xはliを別の投稿に使い回すので、keyが変わったliは前の投稿の印と差し込んだ要素を消す
  function resetRecycledRows() {
    const rows = document.querySelectorAll("main div ul li[cslt_entry_key]");
    for (const row of rows) {
      if (row.getAttribute("cslt_entry_key") === getEntryKey(row)) continue;

      row.querySelectorAll(INSERTED_ELEMENT_SELECTOR).forEach((element) => element.remove());
      for (const element of [row, ...row.querySelectorAll("*")]) {
        for (const name of element.getAttributeNames()) {
          if (name.startsWith("cslt_")) element.removeAttribute(name);
        }
      }
    }
  }

  //表示されているツイートの情報をDOM属性に埋め込む
  function processArticles() {
    if (!_env) return;

    resetRecycledRows();

    //プロモツイートのIDを集める
    collectPromotedIds();

    //まだ埋め込んでいない投稿をまとめて取得する
    const tweets = document.querySelectorAll(
      "main div ul li:not([cslt_tweet_info]):not([cslt_tweet_info_unsupported])",
    );
    for (let i = 0; i < tweets.length; i++) {
      const tweet = tweets[i];

      const key = getEntryKey(tweet);
      if (!key) continue;
      tweet.setAttribute("cslt_entry_key", key);

      //ツイートの場合
      const tweetId = getTweetId(tweet);
      if (tweetId) {
        attachTweetInfo(tweet, tweetId, key.startsWith("promoted-tweet-"));
        continue;
      }

      //keyではツイートと判別できないが、ツイートの要素を持つもの
      //ユーザー一覧・通知はツイートへのリンク(role="link")を持つことがあるので除く
      if (!/^(notification|user|entry)-/.test(key) && getTweetBlocks(tweet).length > 0) {
        attachTweetInfo(tweet, null, false);
        continue;
      }

      //ツイート以外のエントリ(ユーザー一覧、通知)の場合
      const entryInfo = lookupEntryInfo(tweet);
      if (entryInfo === "tweet") {
        //通知欄の返信・メンション・引用は、keyが通知でも中身はツイート
        attachTweetInfo(tweet, null, false);
      } else if (entryInfo) {
        attachTweetInfoJson(tweet, entryInfo);

        //ユーザーの一覧を持つ通知には印を付ける
        if (entryInfo.user_data_array) {
          tweet.setAttribute("cslt_notifications_page_element", "");
        }
      } else if (entryInfo === false) {
        //対応していないエントリには印を付けて、次から飛ばす
        tweet.setAttribute("cslt_tweet_info_unsupported", "");
      }
    }

    /* ユーザーページの処理 */
    attachUserPageInfo();
  }

  /* ツイートの情報の埋め込み */

  //liの中のツイートごとの要素を集める
  function getTweetBlocks(li) {
    const selector = 'div[role="link"][data-href], div[role="article"][data-href]';
    return [...li.querySelectorAll(selector)].filter(
      (block) =>
        /\/status\/\d+/.test(block.getAttribute("data-href")) &&
        //引用など、別のツイートの中に入っているものは除く
        !block.parentElement.closest(selector),
    );
  }

  //ツイートの情報を作ってDOM属性に埋め込む
  function attachTweetInfo(li, keyTweetId, isPromotedEntry) {
    const blocks = getTweetBlocks(li);
    const idOf = (block) =>
      block.getAttribute("data-href").match(/\/status\/(\d+)/)?.[1];

    //ツイートが1件ならliに埋め込む
    if (blocks.length <= 1) {
      const tweetId = (blocks[0] && idOf(blocks[0])) || keyTweetId;
      if (!tweetId) return;

      //promoted-tweet-のkeyは、ストアの状態に関係なく広告扱い
      if (isPromotedEntry) promotedSet.add(tweetId);

      const info = lookupTweet(tweetId);
      if (info) attachTweetInfoJson(li, info);
      return;
    }

    //会話などで複数ある場合は、未処理の要素に1件ずつ埋め込む
    for (const block of blocks) {
      if (block.hasAttribute("cslt_tweet_info")) continue;

      const tweetId = idOf(block);
      if (!tweetId) continue;
      if (isPromotedEntry) promotedSet.add(tweetId);

      const info = lookupTweet(tweetId);
      if (info) attachTweetInfoJson(block, info);
    }
  }

  /* ツイート以外のエントリの情報取得 */

  //liの中のコンポーネントが受け取っているエントリのレコードを取り出す
  function findEntryRecord(src, element) {
    let fiber = getFiber(element);
    for (let depth = 0; fiber && depth < 15; depth++) {
      const recordId = fiber.memoizedProps?.entry?.__id;
      if (recordId) return src.get(recordId);
      fiber = fiber.child;
    }
    return null;
  }

  //エントリのliからユーザー一覧・通知の情報を作る
  function lookupEntryInfo(element) {
    if (!_env) return null;

    try {
      const src = getSource();

      const entry = findEntryRecord(src, element);
      if (!entry) return null;

      const item = get(src, entry.content);
      const content = item ? get(src, item.content) : null;
      if (!content) return false;

      //ツイート(通知欄の返信など)
      if (content.__typename === "TimelineTweet") return "tweet";

      //ユーザー一覧(フォロー・フォロワー・ユーザー検索・リツイートしたユーザーなど)
      if (content.__typename === "TimelineUser") {
        const userResults = get(src, content.user_results);
        const userRecord = userResults ? get(src, userResults.result) : null;
        return userRecord ? toUserOnlyFormat(src, userRecord) : null;
      }

      //通知(いいね・リツイートなど、ユーザーの一覧を持つ通知)
      if (content.__typename === "TimelineNotification") {
        const template = get(src, content.template);
        const fromUsers = template ? getRefs(src, template.from_users) : [];

        const userDataArray = [];
        for (const fromUser of fromUsers) {
          const userResults = get(src, fromUser.id_results);
          const userRecord = userResults ? get(src, userResults.result) : null;
          const formatted = userRecord ? toUserOnlyFormat(src, userRecord) : null;
          if (formatted) userDataArray.push(formatted);
        }
        if (userDataArray.length === 0) return false;

        return { user_data_array: userDataArray };
      }

      return false;
    } catch (e) {
      //取得失敗は無視する
    }
    return null;
  }

  /* ユーザーページのヘッダー */

  //情報を埋め込んだヘッダー(探し直さずに消せるように保持しておく)
  let _userPageHeader = null;

  //ユーザーページのヘッダーにユーザー情報を埋め込む
  function attachUserPageInfo() {
    const segments = location.pathname.split("/").filter(Boolean);
    const screenName = segments[0];
    if (!screenName) return;

    //ツイート詳細画面では何もしない
    if (segments[1] === "status") return;

    //ツイート内以外のh1の2つ上をヘッダーとして扱う
    const heading = [...document.querySelectorAll("main h1")].find(
      (element) => !element.closest("ul, article"),
    );
    const header = heading?.parentElement?.parentElement;

    //画面遷移時などで要素が使い回されると別のユーザーの情報が残るので、現在のヘッダー以外からは消す
    if (_userPageHeader && _userPageHeader !== header) {
      _userPageHeader.removeAttribute("cslt_tweet_info");
      _userPageHeader.removeAttribute("cslt_user_page_user_scr_name");
      _userPageHeader.removeAttribute("cslt_user_page_info_element");
      _userPageHeader = null;
    }
    if (!header) return;

    //同じユーザーで処理済みなら何もしない
    if (header.getAttribute("cslt_user_page_user_scr_name") === screenName) return;

    try {
      const src = getSource();
      const root = src.get("client:root");
      if (!root) return;

      //client:rootのuser_result_by_screen_nameからユーザーを探す
      const suffix = 'screen_name:"' + screenName.toLowerCase() + '")';
      const rootKey = Object.keys(root).find(
        (key) =>
          key.startsWith("user_result_by_screen_name(") &&
          key.includes('"UserProfileHeader"') &&
          key.toLowerCase().endsWith(suffix),
      );
      if (!rootKey) return;

      const userResults = get(src, root[rootKey]);
      const userRecord = userResults ? get(src, userResults.result) : null;
      const formatted = userRecord ? toUserOnlyFormat(src, userRecord) : null;
      if (!formatted) return;

      //ユーザー情報を属性に埋め込む
      header.setAttribute(
        "cslt_tweet_info",
        JSON.stringify({ user_data_array: [formatted] }),
      );
      header.setAttribute("cslt_user_page_user_scr_name", screenName);

      //処理済みフラグ
      header.setAttribute("cslt_user_page_info_element", "");
      _userPageHeader = header;
    } catch (e) {
      //取得失敗は無視する
    }
  }

  /* 情報抽出機能を起動する */
  let _processScheduled = false;
  let _ready = false;
  let _retries = 0;
  let _lastBootAt = 0;

  //起動
  function boot() {
    //Relay Environmentを探す
    const env = getRelayEnv();
    if (!env) {
      return false;
    }

    _ready = true;
    //準備できたことをhtmlの属性で知らせる
    document.documentElement.setAttribute("cslt_relay_adapter", "ready");

    //起動時点でストアにあるプロモツイートのIDを集める
    collectPromotedIds();

    processArticles();

    console.log("CSLT Relay Adapter: Ready");
    return true;
  }

  //Relay Environmentが見つかるまで起動をリトライ
  function tryBoot() {
    _retries++;
    //見つかったら終了
    if (boot()) return;
    //40回(約20秒)で見つからなければ警告して、以降は画面の変化時に探し直す
    if (_retries > 40) {
      console.warn("CSLT Relay Adapter: Relay Environment not found");
      return;
    }

    //次のリトライを予約
    setTimeout(tryBoot, 500);
  }
  setTimeout(tryBoot, 500);

  const mutationObserver = new MutationObserver(function () {
    //Relay Environmentがまだ見つかっていなければ、1秒に1回まで探し直す
    if (!_ready) {
      if (Date.now() - _lastBootAt >= 1000) {
        _lastBootAt = Date.now();
        boot();
      }
      return;
    }

    //次フレームで実行予定ならスキップする
    if (_processScheduled) return;
    _processScheduled = true;

    //抽出は1フレームに1回まで
    requestAnimationFrame(function () {
      _processScheduled = false;
      processArticles();
    });
  });
  //DOMの変更を監視
  mutationObserver.observe(document.documentElement, {
    childList: true,
    subtree: true,
  });

  //本モード動作中メッセージ表示(完全な実装後に消す)
  function setCompatibleModeUserMessage() {
    const closeFlag = localStorage.getItem("cslt_2612a_ref_msg_read");
    if (closeFlag === "true") return;

    class CsltCompatibleModeUserMessage extends HTMLElement {
      constructor() {
        super();
        //閉じるボタンで消されたかどうか
        this.alive = true;
        const shadow = this.attachShadow({ mode: "closed" });

        const style = document.createElement("style");
        style.textContent = `
      :host {
        display: flex;
        align-items: center;
        justify-content: center;
        gap: 12px;
        width: 100%;
        padding: 8px;
        background: #3bff4b66;
        font-size: 14px;
        font-family: sans-serif;
        box-sizing: border-box;
      }
      span {
        white-space: pre-line;
      }
    `;

        const text = document.createElement("div");
        text.innerHTML = `
    [CSLT開発者からのメッセージ]
    <br/>
    Xの大規模な仕様変更への対応が一段落し、仮実装モードから通常モードへ移行しました。
    <br/>
    ただし、Xの内部仕様は今後も頻繁に変わる可能性があり、一部の機能が正常に動作しない場合があります。
    <br/>
    引き続き対応を進めてまいりますので、ご理解のほどよろしくお願いいたします。
    <br/>
    <a href="https://github.com/kawa-nobu/Clean-Spam-Link-Tweet/wiki/%E5%A4%A7%E8%A6%8F%E6%A8%A1%E3%81%AA%E4%BB%95%E6%A7%98%E5%A4%89%E6%9B%B4%E3%81%AB%E3%81%A4%E3%81%84%E3%81%A6" target="_blank" rel="noopener noreferrer">詳細はこちら</a>
    （閉じると次回以降表示されません）`;

        const btn = document.createElement("button");
        btn.textContent = "閉じる";
        btn.style = 'text-wrap-mode: nowrap;';
        btn.addEventListener("click", () => {
          localStorage.setItem("cslt_2612a_ref_msg_read", true);
          this.alive = false;
          this.remove();
        });

        shadow.append(style, text, btn);
      }

      //閉じるボタン以外で消された場合(Xの再描画など)は付け直す
      disconnectedCallback() {
        if (!this.alive) return;
        setTimeout(() => document.body.prepend(this), 0);
      }
    }

    customElements.define(
      "cslt-compatible-message-banner",
      CsltCompatibleModeUserMessage,
    );
    document.body.prepend(new CsltCompatibleModeUserMessage());
  }
})();