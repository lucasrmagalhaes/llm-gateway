.DEFAULT_GOAL := help
.PHONY: help install dev lint format typecheck test coverage build check load eval eval-check demo demo-local up down obs-up obs-down

help: ## Lista os alvos
	@grep -E '^[a-z-]+:.*## ' $(MAKEFILE_LIST) | awk 'BEGIN {FS = ":.*## "}; {printf "  %-10s %s\n", $$1, $$2}'

install: ## Instala as dependências travadas no package-lock.json
	npm ci

dev: ## Sobe o gateway em http://localhost:8080 com recarga
	npm run dev

lint: ## Lint e checagem de formatação (Biome)
	npm run lint

format: ## Aplica formatação e correções seguras
	npm run format

typecheck: ## Checa os tipos de src, test e scripts
	npm run typecheck

test: ## Roda os testes
	npm test

coverage: ## Roda os testes com cobertura e piso mínimo
	npm run test:coverage

build: ## Compila para dist/
	npm run build

check: ## Tudo que o CI roda, menos Redis e teste de carga
	npm run check

load: ## Teste de carga completo. Regrava benchmark/latest.json
	npm run load

eval: ## Avaliações (cache semântico e guardrails). Regrava eval/results e os blocos gerados do README
	npm run eval

eval-check: ## Confere os pisos de qualidade das avaliações sem gravar nada (o mesmo que o CI)
	npm run eval:check

demo: ## Demo sem chave: Docker Compose, seis pedidos verificados. Deixa o gateway em http://127.0.0.1:8080
	bash scripts/demo.sh docker

demo-local: ## A mesma demo só com Node, sem Docker
	bash scripts/demo.sh local

up: ## Gateway e Redis com Docker Compose
	docker compose up --build

down: ## Derruba o Compose
	docker compose down

obs-up: ## Gateway e Redis com collector, Jaeger, Prometheus e Grafana (docs/OBSERVABILIDADE.md)
	docker compose -f docker-compose.yml -f docker-compose.observability.yml up --build

obs-down: ## Derruba o Compose com a observabilidade
	docker compose -f docker-compose.yml -f docker-compose.observability.yml down
