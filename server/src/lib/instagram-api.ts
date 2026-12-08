import { createHmac, timingSafeEqual } from "node:crypto";
import { env } from "../config/env.js";

const GRAPH_API_VERSION = "v21.0";

// Confere X-Hub-Signature-256 do webhook contra o INSTAGRAM_APP_SECRET. Sem app
// secret configurado (dev local sem esse valor definido) a verificacao e pulada -
// nunca deixe isso acontecer em producao (ver aviso em server.ts).
export function verificarAssinaturaDoWebhook(payloadCru: Buffer, assinaturaRecebida: string | undefined): boolean {
  if (!env.INSTAGRAM_APP_SECRET) {
    return true;
  }
  if (!assinaturaRecebida) {
    return false;
  }

  const esperado = `sha256=${createHmac("sha256", env.INSTAGRAM_APP_SECRET).update(payloadCru).digest("hex")}`;
  const bufEsperado = Buffer.from(esperado);
  const bufRecebido = Buffer.from(assinaturaRecebida);
  if (bufEsperado.length !== bufRecebido.length) {
    return false;
  }
  return timingSafeEqual(bufEsperado, bufRecebido);
}

// Lancado quando a Graph API rejeita a chamada por token invalido/expirado/revogado
// (HTTP 401, ou o codigo de erro 190/OAuthException que a Meta usa pra isso) - sinal
// pro chamador marcar a conexao como "expirada" no painel (ver instagram-notify.ts e
// doc 14), em vez de so um erro de envio generico.
export class InstagramAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InstagramAuthError";
  }
}

// Retorna o mid (ID da mensagem) atribuido pelo Instagram, usado para deduplicar
// reentregas do webhook e distinguir echo do proprio agente de resposta humana.
export async function enviarMensagemInstagram(accessToken: string, igSenderId: string, texto: string): Promise<string> {
  const resposta = await fetch(`https://graph.instagram.com/${GRAPH_API_VERSION}/me/messages`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${accessToken}` },
    body: JSON.stringify({ recipient: { id: igSenderId }, message: { text: texto } }),
  });

  if (!resposta.ok) {
    const corpo = await resposta.text();
    if (resposta.status === 401 || /"code"\s*:\s*190/.test(corpo) || /OAuthException/.test(corpo)) {
      throw new InstagramAuthError(`Token do Instagram invalido/expirado (${resposta.status}): ${corpo}`);
    }
    throw new Error(`Falha ao enviar mensagem no Instagram (${resposta.status}): ${corpo}`);
  }

  const dados = (await resposta.json()) as { message_id?: string };
  return dados.message_id ?? "";
}

// Doc 33 - nome/foto de perfil do cliente que mandou a mensagem, pra aparecer no
// painel em vez do ig_sender_id cru. Lanca em qualquer falha (token expirado, sem
// permissao, rate limit) - quem chama trata como melhor esforco (fica sem nome/foto).
export async function obterPerfilInstagram(accessToken: string, igSenderId: string): Promise<{ nome: string | null; fotoUrl: string | null }> {
  const resposta = await fetch(`https://graph.instagram.com/${GRAPH_API_VERSION}/${igSenderId}?fields=name,profile_pic`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });

  if (!resposta.ok) {
    const corpo = await resposta.text();
    if (resposta.status === 401 || /"code"\s*:\s*190/.test(corpo) || /OAuthException/.test(corpo)) {
      throw new InstagramAuthError(`Token do Instagram invalido/expirado (${resposta.status}): ${corpo}`);
    }
    throw new Error(`Falha ao buscar perfil do Instagram (${resposta.status}): ${corpo}`);
  }

  const dados = (await resposta.json()) as { name?: string; profile_pic?: string };
  return { nome: dados.name ?? null, fotoUrl: dados.profile_pic ?? null };
}

// Renova um token de longa duracao do Instagram por mais 60 dias. A Meta exige que o
// token tenha pelo menos 24h e ainda nao tenha expirado; um token ja vencido nao tem
// como ser renovado (so reconectando). Token invalido/expirado -> InstagramAuthError.
export async function renovarTokenInstagram(accessToken: string): Promise<{ accessToken: string; expiraEmSegundos: number }> {
  const url = `https://graph.instagram.com/refresh_access_token?grant_type=ig_refresh_token&access_token=${encodeURIComponent(accessToken)}`;
  const resposta = await fetch(url);

  if (!resposta.ok) {
    const corpo = await resposta.text();
    if (resposta.status === 401 || /"code"\s*:\s*190/.test(corpo) || /OAuthException/.test(corpo)) {
      throw new InstagramAuthError(`Token do Instagram invalido/expirado (${resposta.status}): ${corpo}`);
    }
    throw new Error(`Falha ao renovar token do Instagram (${resposta.status}): ${corpo}`);
  }

  const dados = (await resposta.json()) as { access_token?: string; expires_in?: number };
  if (!dados.access_token || !dados.expires_in) {
    throw new Error("Resposta da renovacao do token do Instagram sem access_token/expires_in");
  }
  return { accessToken: dados.access_token, expiraEmSegundos: dados.expires_in };
}
