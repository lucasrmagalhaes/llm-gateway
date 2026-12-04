.DEFAULT_GOAL := help
.PHONY: help install dev lint format typecheck test coverage build check load eval up down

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

eval: ## Avaliação do cache semântico. Regrava eval/results/semantic-cache.json
	npm run eval:semantic

up: ## Gateway e Redis com Docker Compose
	docker compose up --build

down: ## Derruba o Compose
	docker compose down
