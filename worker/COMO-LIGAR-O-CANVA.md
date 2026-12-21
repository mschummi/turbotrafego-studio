# Ligar o TurboTráfego Studio ao Canva

A app "TurboTráfego" já está criada no Canva Developers (canva.com/developers, Seus apps). Faltam estes passos.

## 1. Ativar o MFA na conta Canva (tu)
Canva, Definições da conta, Login e segurança, Autenticação de vários fatores. Sem isto o Canva não liberta a API REST.

## 2. Criar o Worker na Cloudflare
1. Cloudflare, Workers e Pages, Criar, Worker. Nome: `turbotrafego-canva`.
2. Editar código, colar o conteúdo de `canva-worker.js`, Implementar.
3. Storage e bases de dados, KV, criar namespace `turbotrafego-canva`.
4. No Worker, Definições, Associações (Bindings), adicionar KV com o nome de variável `CANVA_KV`, apontado ao namespace do passo 3.

O endereço fica `https://turbotrafego-canva.<a-tua-conta>.workers.dev`.

## 3. Configurar a app no Canva (Outside Canva, Start integrating)
- Redirect URL: `https://turbotrafego-canva.souwer2007.workers.dev/canva/callback` (já configurado)
- Scopes: design:content (read e write), design:meta (read), asset (read e write), profile (read)
- Copia o Client ID. Gera o Client secret.

## 4. Variáveis do Worker (Definições, Variáveis e segredos)
| Nome | Tipo | Valor |
|---|---|---|
| CANVA_CLIENT_ID | Texto | o Client ID |
| CANVA_CLIENT_SECRET | Segredo | o Client secret (cola-o tu, nunca no chat) |
| REDIRECT_URI | Texto | o mesmo Redirect URL do passo 3 |
| ALLOWED_ORIGIN | Texto | `https://mschummi.github.io` |

## 5. No Studio
Definições, Canva: cola o endereço do Worker, Ligar ao Canva, autoriza. Depois, em Carrosséis, "Criar no Canva (editável)".

## Notas
- A app está em rascunho. Em princípio funciona para a tua própria conta sem revisão do Canva (confirmar no primeiro teste). Para clientes usarem, a app tem de ser submetida para revisão.
- O carrossel vai como PPTX: fundo em imagem e títulos e textos como caixas de texto editáveis. Se o Canva não tiver a fonte, troca por uma parecida e ajustas no editor.
