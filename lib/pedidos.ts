import {
  addDoc,
  arrayUnion,
  collection,
  doc,
  onSnapshot,
  orderBy,
  query,
  updateDoc,
  where,
  type Unsubscribe,
} from "firebase/firestore";
import { db } from "./firebase";
import { getProduto } from "./produtos";
import type { FormaPagamento, Pedido, PedidoEstado, PedidoItem } from "./types";
import { rotuloVariacao } from "./mappers";

function toPedido(id: string, data: Record<string, unknown>): Pedido {
  return {
    id,
    numero: (data.numero as string) ?? "",
    clienteId: (data.clienteId as string) ?? "",
    cliente: (data.cliente as string) ?? "",
    telefone: (data.telefone as string) ?? "",
    estado: (data.estado as PedidoEstado) ?? "em_negociacao",
    criadoEm: (data.criadoEm as string) ?? "",
    itens: (data.itens as PedidoItem[]) ?? [],
    frete: (data.frete as number) ?? 0,
    desconto: data.desconto as number | undefined,
    cupom: data.cupom as string | undefined,
    endereco: (data.endereco as string) ?? "",
    enderecoMudou: (data.enderecoMudou as boolean) ?? false,
    historico: (data.historico as Pedido["historico"]) ?? [],
    comprovanteUrl: data.comprovanteUrl as string | undefined,
    comprovanteEnviadoEm: data.comprovanteEnviadoEm as string | undefined,
    valorComprovante: data.valorComprovante as number | undefined,
    ultimaRecusa: data.ultimaRecusa as Pedido["ultimaRecusa"],
    pagamento: data.pagamento as FormaPagamento | undefined,
    trocoPara: data.trocoPara as number | undefined,
    observacoes: data.observacoes as string | undefined,
    retirada: data.retirada as boolean | undefined,
  };
}

/** Assina os pedidos de um cliente, mais recentes primeiro. */
export function subscribePedidosDoCliente(
  clienteId: string,
  onChange: (pedidos: Pedido[]) => void
): Unsubscribe {
  const q = query(
    collection(db, "pedidos"),
    where("clienteId", "==", clienteId),
    orderBy("criadoEm", "desc")
  );
  return onSnapshot(q, (snap) => {
    onChange(snap.docs.map((d) => toPedido(d.id, d.data())));
  });
}

export function subscribePedido(
  pedidoId: string,
  onChange: (pedido: Pedido | null) => void
): Unsubscribe {
  return onSnapshot(doc(db, "pedidos", pedidoId), (snap) => {
    onChange(snap.exists() ? toPedido(snap.id, snap.data()) : null);
  });
}

export interface NovoPedidoInput {
  numero: string;
  clienteId: string;
  cliente: string;
  telefone: string;
  itens: PedidoItem[];
  frete: number;
  desconto?: number;
  cupom?: string;
  endereco: string;
  enderecoMudou: boolean;
  pagamento: FormaPagamento;
  trocoPara?: number;
  observacoes?: string;
  retirada: boolean;
}

/** Total a pagar: itens + frete - desconto do cupom. */
export function pedidoTotal(p: Pedido): number {
  return p.itens.reduce((s, i) => s + i.preco * i.qtd, 0) + p.frete - (p.desconto ?? 0);
}

/**
 * Todos os itens têm estoque cadastrado para a quantidade pedida? (lido agora do banco)
 * Tintometria (todasCores) não controla estoque por cor: basta a variação estar ativa.
 * Em erro de leitura responde false, e o pedido cai na conferência da loja.
 */
export async function estoqueCobrePedido(itens: PedidoItem[]): Promise<boolean> {
  try {
    const produtos = await Promise.all(itens.map((i) => getProduto(i.produtoId)));
    return itens.every((item, n) => {
      const produto = produtos[n];
      // Tintometria: o item guarda "Cor escolhida|Volume"; a variação do produto é "__todas__|Volume".
      const chave = produto?.todasCores ? `__todas__|${item.variacao.split("|")[1]}` : item.variacao;
      const variacao = produto?.variacoes[chave];
      if (!produto || !variacao?.ativo) return false;
      return produto.todasCores === true || variacao.estoque >= item.qtd;
    });
  } catch {
    return false;
  }
}

/**
 * Cria um pedido novo. Com estoque para tudo nasce "aguardando_pagamento" (cliente já paga);
 * sem estoque nasce "em_negociacao" e espera a loja liberar.
 */
export async function criarPedido(input: NovoPedidoInput, estado: PedidoEstado): Promise<string> {
  const agora = new Date().toISOString();
  const docRef = await addDoc(collection(db, "pedidos"), {
    ...input,
    estado,
    criadoEm: agora,
    historico: [
      {
        estado,
        quando: agora,
        quem: input.cliente,
        ...(estado === "aguardando_pagamento" ? { observacao: "Estoque disponível: pagamento liberado automaticamente" } : {}),
      },
    ],
  });
  return docRef.id;
}

/** Avança o pedido para "aguardando_confirmacao" ao anexar o comprovante PIX enviado pelo cliente. */
export async function enviarComprovante(
  pedidoId: string,
  comprovanteUrl: string,
  valorComprovante: number,
  quem: string
): Promise<void> {
  const agora = new Date().toISOString();
  await updateDoc(doc(db, "pedidos", pedidoId), {
    estado: "aguardando_confirmacao" satisfies PedidoEstado,
    comprovanteUrl,
    comprovanteEnviadoEm: agora,
    valorComprovante,
    historico: arrayUnion({
      estado: "aguardando_confirmacao",
      quando: agora,
      quem,
      observacao: "Comprovante enviado",
    }),
  });
}

/** Cancela um pedido em negociação, a pedido do cliente. */
export async function cancelarPedido(pedidoId: string, quem: string): Promise<void> {
  const agora = new Date().toISOString();
  await updateDoc(doc(db, "pedidos", pedidoId), {
    estado: "cancelado" satisfies PedidoEstado,
    historico: arrayUnion({
      estado: "cancelado",
      quando: agora,
      quem,
      observacao: "Cancelado pelo cliente",
    }),
  });
}

/** Pedido ainda não liberado pela loja (ou encerrado): não pode pagar nem mandar comprovante. */
export function pagamentoBloqueado(p: Pedido): boolean {
  if ((p.pagamento ?? "pix") !== "pix") return true; // paga na entrega/retirada
  return p.estado === "em_negociacao" || p.estado === "cancelado" || p.estado === "expirado";
}

export const FORMA_PAGAMENTO_LABEL: Record<FormaPagamento, string> = {
  pix: "Pix",
  dinheiro: "Dinheiro",
  credito: "Cartão de crédito (maquininha)",
  debito: "Cartão de débito (maquininha)",
};

/**
 * Estado com que o pedido nasce. Sem estoque: a loja confere ("em_negociacao").
 * Com estoque: Pix vai para o pagamento; dinheiro/cartão (paga na entrega/retirada) já vai para separação.
 */
export function estadoInicial(comEstoque: boolean, pagamento: FormaPagamento): PedidoEstado {
  if (!comEstoque) return "em_negociacao";
  return pagamento === "pix" ? "aguardando_pagamento" : "separacao";
}

/** Por que o PIX/comprovante está bloqueado (texto para o cliente). */
export function motivoBloqueio(p: Pedido): string {
  if ((p.pagamento ?? "pix") !== "pix") return "Este pedido é pago na entrega ou na retirada, não precisa de PIX.";
  if (p.estado === "em_negociacao") return "A loja está conferindo seu pedido. O pagamento via PIX é liberado logo depois.";
  return "Este pedido não está mais aguardando pagamento.";
}

const reais = (n: number) => n.toLocaleString("pt-BR", { style: "currency", currency: "BRL" });

/** Link wa.me da loja. O número do painel vem com espaços/hífen e às vezes sem o 55. */
export function linkWhatsappLoja(numero: string, texto: string): string {
  const d = numero.replace(/\D/g, "");
  return `https://wa.me/${d.length <= 11 ? `55${d}` : d}?text=${encodeURIComponent(texto)}`;
}

/** Mensagem do pedido para o dono (formatação do WhatsApp: *negrito*). */
export function mensagemPedidoWhatsapp(p: {
  numero: string;
  cliente: string;
  telefone?: string;
  itens: PedidoItem[];
  frete: number;
  desconto?: number;
  cupom?: string;
  endereco: string;
  retirada?: boolean;
  pagamento: FormaPagamento;
  trocoPara?: number;
  observacoes?: string;
}): string {
  const subtotal = p.itens.reduce((s, i) => s + i.preco * i.qtd, 0);
  const total = subtotal + p.frete - (p.desconto ?? 0);
  return [
    `*Novo pedido ${p.numero}*`,
    `Cliente: ${p.cliente}${p.telefone ? ` (${p.telefone})` : ""}`,
    "",
    "*Itens*",
    ...p.itens.map((i) => `• ${i.qtd}x ${i.nome} (${rotuloVariacao(i.variacao)}) - ${reais(i.preco * i.qtd)}`),
    "",
    `Subtotal: ${reais(subtotal)}`,
    `Frete: ${p.frete > 0 ? reais(p.frete) : "Grátis"}`,
    ...(p.desconto ? [`Desconto${p.cupom ? ` (${p.cupom})` : ""}: -${reais(p.desconto)}`] : []),
    `*Total: ${reais(total)}*`,
    "",
    `Pagamento: ${FORMA_PAGAMENTO_LABEL[p.pagamento]}${p.trocoPara ? ` (troco para ${reais(p.trocoPara)})` : ""}`,
    ...(p.endereco ? [`${p.retirada ? "Retirar em" : "Entregar em"}: ${p.endereco}`] : []),
    ...(p.observacoes ? [`Obs: ${p.observacoes}`] : []),
  ].join("\n");
}
