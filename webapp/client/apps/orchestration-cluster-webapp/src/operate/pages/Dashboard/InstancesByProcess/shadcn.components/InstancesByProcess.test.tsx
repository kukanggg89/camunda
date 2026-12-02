/*
 * Copyright Camunda Services GmbH and/or licensed to Camunda Services GmbH under
 * one or more contributor license agreements. See the NOTICE file distributed
 * with this work for additional information regarding copyright ownership.
 * Licensed under the Camunda License 1.0. You may not use this file
 * except in compliance with the Camunda License 1.0.
 */

import {it} from '#/vitest-modules/test-extend';
import {renderWithRouter} from '#/vitest-modules/render-with-router';
import {afterEach, beforeEach, describe, expect, vi} from 'vitest';
import {http, HttpResponse} from 'msw';
import {z} from 'zod';
import {userEvent} from 'vitest/browser';
import {render} from 'vitest-browser-react';
import {endpoints} from '@camunda/camunda-api-zod-schemas/8.11';
import {TooltipProvider} from '@camunda/design-system';
import {QueryClient, QueryClientProvider} from '@tanstack/react-query';
import {
	Outlet,
	RouterProvider,
	createMemoryHistory,
	createRootRouteWithContext,
	createRoute,
	createRouter,
} from '@tanstack/react-router';
import {
	mockGetProcessDefinitionInstanceStatisticsEndpoint,
	mockGetProcessDefinitionInstanceVersionStatisticsEndpoint,
	mockQueryProcessDefinitionsEndpoint,
} from '#/shared-test-modules/mock-handlers';
import {
	createProcessDefinitionInstanceStatistics,
	createProcessDefinitionInstanceVersionStatistics,
} from '#/shared-test-modules/api-mocks/process-definition-statistics';
import {createPaginatedResponse} from '#/shared-test-modules/api-mocks/shared';
import {
	createProcessDefinition,
	createQueryProcessDefinitionsResponse,
} from '#/shared-test-modules/api-mocks/process-definitions';
import {createSystemConfiguration} from '#/shared-test-modules/api-mocks/system-configuration';
import {InstancesByProcess} from './InstancesByProcess';

const REQUEST_SCHEMA = z.object({
	sort: z.array(
		z.object({
			field: z.enum(['activeInstancesWithIncidentCount', 'activeInstancesWithoutIncidentCount']),
			order: z.literal('DESC'),
		}),
	),
	page: z.object({
		limit: z.literal(50),
		from: z.number().optional(),
	}),
});
const FAILURE_RESPONSE = new HttpResponse(null, {status: 400});
const ERROR_RESPONSE = new HttpResponse(null, {status: 500});
const NO_DRAINING_RESPONSE = HttpResponse.json(createQueryProcessDefinitionsResponse());
const ALPHA_PROCESS_LINK_NAME = '1 instance with incidents Alpha Process – 6 instances in 1 version 5 active instances';
const BETA_PROCESS_LINK_NAME = '0 instances with incidents Beta Process – 3 instances in 1 version 3 active instances';

const PAGE_1_RESPONSE = HttpResponse.json(
	createPaginatedResponse({
		items: [
			createProcessDefinitionInstanceStatistics({
				processDefinitionId: 'p1',
				latestProcessDefinitionName: 'Alpha Process',
				activeInstancesWithoutIncidentCount: 5,
				activeInstancesWithIncidentCount: 1,
			}),
			createProcessDefinitionInstanceStatistics({
				processDefinitionId: 'p2',
				latestProcessDefinitionName: 'Beta Process',
				activeInstancesWithoutIncidentCount: 3,
			}),
		],
		page: {totalItems: 2, startCursor: null, endCursor: null, hasMoreTotalItems: false},
	}),
);

async function renderWithSharedClient(queryClient: QueryClient) {
	const rootRoute = createRootRouteWithContext<{queryClient: QueryClient}>()({
		component: () => <Outlet />,
	});

	const testRoute = createRoute({
		getParentRoute: () => rootRoute,
		path: '/operate-preview',
		component: () => <InstancesByProcess />,
	});

	const router = createRouter({
		routeTree: rootRoute.addChildren([testRoute]),
		history: createMemoryHistory({initialEntries: ['/operate-preview']}),
		defaultPendingMinMs: 0,
		defaultNotFoundComponent: () => null,
		context: {
			queryClient,
		},
	});

	await router.load();

	return render(
		<TooltipProvider>
			<QueryClientProvider client={queryClient}>
				<RouterProvider router={router} />
			</QueryClientProvider>
		</TooltipProvider>,
	);
}

describe('<InstancesByProcess />', () => {
	beforeEach(() => {
		sessionStorage.setItem('clientConfig', JSON.stringify(createSystemConfiguration()));
	});

	afterEach(() => {
		sessionStorage.clear();
	});

	it('should render the list of instances by process', async ({worker}) => {
		worker.use(
			mockGetProcessDefinitionInstanceStatisticsEndpoint({
				schema: REQUEST_SCHEMA,
				successResponse: PAGE_1_RESPONSE,
				failureResponse: FAILURE_RESPONSE,
			}),
			mockQueryProcessDefinitionsEndpoint({successResponse: NO_DRAINING_RESPONSE}),
		);

		const screen = await renderWithRouter(() => <InstancesByProcess />, {path: '/operate-preview'});

		await expect.element(screen.getByRole('link', {name: ALPHA_PROCESS_LINK_NAME})).toBeVisible();
		await expect.element(screen.getByRole('link', {name: BETA_PROCESS_LINK_NAME})).toBeVisible();
	});

	it('should show an error state when the request fails', async ({worker}) => {
		worker.use(
			mockGetProcessDefinitionInstanceStatisticsEndpoint({
				successResponse: ERROR_RESPONSE,
			}),
			mockQueryProcessDefinitionsEndpoint({successResponse: NO_DRAINING_RESPONSE}),
		);

		const screen = await renderWithRouter(() => <InstancesByProcess />, {path: '/operate-preview'});

		await expect.element(screen.getByRole('table', {name: 'Process instances by name'})).toBeVisible();
		await expect.element(screen.getByText("Couldn't fetch data")).toBeVisible();
	});

	it('should show a draining indicator for process definitions scheduled for deletion', async ({worker}) => {
		worker.use(
			mockGetProcessDefinitionInstanceStatisticsEndpoint({
				schema: REQUEST_SCHEMA,
				successResponse: PAGE_1_RESPONSE,
				failureResponse: FAILURE_RESPONSE,
			}),
			mockQueryProcessDefinitionsEndpoint({
				successResponse: HttpResponse.json(
					createQueryProcessDefinitionsResponse({
						items: [createProcessDefinition({processDefinitionId: 'p2', state: 'DRAINING'})],
					}),
				),
			}),
		);

		const screen = await renderWithRouter(() => <InstancesByProcess />, {path: '/operate-preview'});

		const betaProcessLink = screen.getByRole('link', {name: BETA_PROCESS_LINK_NAME});
		const alphaProcessLink = screen.getByRole('link', {name: ALPHA_PROCESS_LINK_NAME});
		await expect.element(betaProcessLink).toBeVisible();
		await expect.element(alphaProcessLink).toBeVisible();

		await expect.element(betaProcessLink.getByTestId('draining-indicator')).toBeVisible();
		await expect.element(betaProcessLink.getByTestId('draining-indicator')).not.toHaveAttribute('tabindex');
		await expect.element(alphaProcessLink.getByTestId('draining-indicator')).not.toBeInTheDocument();
	});

	it('should show a draining indicator for a specific draining version when expanded', async ({worker}) => {
		worker.use(
			mockGetProcessDefinitionInstanceStatisticsEndpoint({
				schema: REQUEST_SCHEMA,
				successResponse: HttpResponse.json(
					createPaginatedResponse({
						items: [
							createProcessDefinitionInstanceStatistics({
								processDefinitionId: 'p1',
								latestProcessDefinitionName: 'Alpha Process',
								hasMultipleVersions: true,
								activeInstancesWithoutIncidentCount: 4,
							}),
						],
						page: {totalItems: 1, startCursor: null, endCursor: null, hasMoreTotalItems: false},
					}),
				),
				failureResponse: FAILURE_RESPONSE,
			}),
			mockQueryProcessDefinitionsEndpoint({
				successResponse: HttpResponse.json(
					createQueryProcessDefinitionsResponse({
						items: [
							createProcessDefinition({processDefinitionId: 'p1', processDefinitionKey: 'v2', state: 'DRAINING'}),
						],
					}),
				),
			}),
			mockGetProcessDefinitionInstanceVersionStatisticsEndpoint({
				successResponse: HttpResponse.json(
					createPaginatedResponse({
						items: [
							createProcessDefinitionInstanceVersionStatistics({
								processDefinitionId: 'p1',
								processDefinitionKey: 'v2',
								processDefinitionVersion: 2,
								activeInstancesWithoutIncidentCount: 3,
							}),
							createProcessDefinitionInstanceVersionStatistics({
								processDefinitionId: 'p1',
								processDefinitionKey: 'v1',
								processDefinitionVersion: 1,
								activeInstancesWithoutIncidentCount: 1,
							}),
						],
						page: {totalItems: 2, startCursor: null, endCursor: null, hasMoreTotalItems: false},
					}),
				),
			}),
		);

		const screen = await renderWithRouter(() => <InstancesByProcess />, {path: '/operate-preview'});

		await expect.element(screen.getByText(/Alpha Process/)).toBeVisible();
		await userEvent.click(screen.getByRole('button', {name: 'Expand row'}));

		const version2Link = screen.getByRole('link').filter({hasText: /version 2/});
		const version1Link = screen.getByRole('link').filter({hasText: /version 1/});
		await expect.element(version2Link).toBeVisible();
		await expect.element(version1Link).toBeVisible();

		await expect.element(version2Link.getByTestId('draining-indicator')).toBeVisible();
		await expect.element(version1Link.getByTestId('draining-indicator')).not.toBeInTheDocument();
	});

	it('should not duplicate detail requests when a row is expanded after a completed parent refresh', async ({
		worker,
	}) => {
		vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval']});
		try {
			const parentResponse = (name: string) =>
				HttpResponse.json(
					createPaginatedResponse({
						items: [
							createProcessDefinitionInstanceStatistics({
								processDefinitionId: 'p1',
								latestProcessDefinitionName: name,
								hasMultipleVersions: true,
								activeInstancesWithoutIncidentCount: 4,
							}),
						],
						page: {totalItems: 1, startCursor: null, endCursor: null, hasMoreTotalItems: false},
					}),
				);
			const versionResponse = (key: string, version: number) =>
				HttpResponse.json(
					createPaginatedResponse({
						items: [
							createProcessDefinitionInstanceVersionStatistics({
								processDefinitionId: 'p1',
								processDefinitionKey: key,
								processDefinitionVersion: version,
								activeInstancesWithoutIncidentCount: 3,
							}),
						],
						page: {totalItems: 1, startCursor: null, endCursor: null, hasMoreTotalItems: false},
					}),
				);
			worker.use(
				http.post(
					endpoints.getProcessDefinitionInstanceStatistics.getUrl(),
					async () => parentResponse('Alpha Process'),
					{
						once: true,
					},
				),
				http.post(endpoints.getProcessDefinitionInstanceStatistics.getUrl(), async () =>
					parentResponse('Alpha Refreshed'),
				),
				mockQueryProcessDefinitionsEndpoint({successResponse: NO_DRAINING_RESPONSE}),
				http.post(
					endpoints.getProcessDefinitionInstanceVersionStatistics.getUrl(),
					async () => versionResponse('v2', 2),
					{
						once: true,
					},
				),
				http.post(endpoints.getProcessDefinitionInstanceVersionStatistics.getUrl(), async () =>
					versionResponse('v3', 3),
				),
			);

			const screen = await renderWithRouter(() => <InstancesByProcess />, {path: '/operate-preview'});

			await expect.element(screen.getByRole('button', {name: 'Expand row'})).toBeVisible();
			await vi.advanceTimersByTimeAsync(5000);
			await expect.element(screen.getByRole('link', {name: /Alpha Refreshed/})).toBeVisible();

			await userEvent.click(screen.getByRole('button', {name: 'Expand row'}));
			await vi.advanceTimersByTimeAsync(1000);
			await expect.element(screen.getByRole('link').filter({hasText: /version 2/})).toBeVisible();
			await vi.advanceTimersByTimeAsync(1000);
			await expect.element(screen.getByRole('link').filter({hasText: /version 3/})).not.toBeInTheDocument();
		} finally {
			vi.useRealTimers();
		}
	});

	it('should not duplicate detail requests when recovering from an initial detail failure', async ({worker}) => {
		vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval']});
		try {
			const versionResponse = (key: string, version: number) =>
				HttpResponse.json(
					createPaginatedResponse({
						items: [
							createProcessDefinitionInstanceVersionStatistics({
								processDefinitionId: 'p1',
								processDefinitionKey: key,
								processDefinitionVersion: version,
								activeInstancesWithoutIncidentCount: 3,
							}),
						],
						page: {totalItems: 1, startCursor: null, endCursor: null, hasMoreTotalItems: false},
					}),
				);
			worker.use(
				http.post(endpoints.getProcessDefinitionInstanceStatistics.getUrl(), async () =>
					HttpResponse.json(
						createPaginatedResponse({
							items: [
								createProcessDefinitionInstanceStatistics({
									processDefinitionId: 'p1',
									latestProcessDefinitionName: 'Alpha Process',
									hasMultipleVersions: true,
									activeInstancesWithoutIncidentCount: 4,
								}),
							],
							page: {totalItems: 1, startCursor: null, endCursor: null, hasMoreTotalItems: false},
						}),
					),
				),
				mockQueryProcessDefinitionsEndpoint({successResponse: NO_DRAINING_RESPONSE}),
				http.post(endpoints.getProcessDefinitionInstanceVersionStatistics.getUrl(), async () => ERROR_RESPONSE, {
					once: true,
				}),
				http.post(
					endpoints.getProcessDefinitionInstanceVersionStatistics.getUrl(),
					async () => versionResponse('v2', 2),
					{
						once: true,
					},
				),
				http.post(endpoints.getProcessDefinitionInstanceVersionStatistics.getUrl(), async () =>
					versionResponse('v3', 3),
				),
			);

			const screen = await renderWithSharedClient(new QueryClient({defaultOptions: {queries: {retry: false}}}));

			await expect.element(screen.getByRole('button', {name: 'Expand row'})).toBeVisible();
			await userEvent.click(screen.getByRole('button', {name: 'Expand row'}));
			await vi.advanceTimersByTimeAsync(5000);
			await vi.advanceTimersByTimeAsync(1000);
			await expect.element(screen.getByRole('link').filter({hasText: /version 2/})).toBeVisible();
			await vi.advanceTimersByTimeAsync(1000);
			await expect.element(screen.getByRole('link').filter({hasText: /version 3/})).not.toBeInTheDocument();
		} finally {
			vi.useRealTimers();
		}
	});

	it('should request detail data again when a refresh arrives while details are suspended', async ({worker}) => {
		vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval']});
		try {
			worker.use(
				http.post(endpoints.getProcessDefinitionInstanceStatistics.getUrl(), async () =>
					HttpResponse.json(
						createPaginatedResponse({
							items: [
								createProcessDefinitionInstanceStatistics({
									processDefinitionId: 'p1',
									latestProcessDefinitionName: 'Alpha Process',
									hasMultipleVersions: true,
									activeInstancesWithoutIncidentCount: 4,
								}),
							],
							page: {totalItems: 1, startCursor: null, endCursor: null, hasMoreTotalItems: false},
						}),
					),
				),
				mockQueryProcessDefinitionsEndpoint({successResponse: NO_DRAINING_RESPONSE}),
				http.post(
					endpoints.getProcessDefinitionInstanceVersionStatistics.getUrl(),
					async () => {
						await new Promise<void>((resolve) => {
							setTimeout(() => resolve(), 6000);
						});
						return HttpResponse.json(
							createPaginatedResponse({
								items: [
									createProcessDefinitionInstanceVersionStatistics({
										processDefinitionId: 'p1',
										processDefinitionKey: 'v2',
										processDefinitionVersion: 2,
										activeInstancesWithoutIncidentCount: 3,
									}),
								],
								page: {totalItems: 1, startCursor: null, endCursor: null, hasMoreTotalItems: false},
							}),
						);
					},
					{once: true},
				),
				http.post(endpoints.getProcessDefinitionInstanceVersionStatistics.getUrl(), async () => {
					return HttpResponse.json(
						createPaginatedResponse({
							items: [
								createProcessDefinitionInstanceVersionStatistics({
									processDefinitionId: 'p1',
									processDefinitionKey: 'v3',
									processDefinitionVersion: 3,
									activeInstancesWithoutIncidentCount: 4,
								}),
							],
							page: {totalItems: 1, startCursor: null, endCursor: null, hasMoreTotalItems: false},
						}),
					);
				}),
			);

			const screen = await renderWithRouter(() => <InstancesByProcess />, {path: '/operate-preview'});

			await expect.element(screen.getByRole('button', {name: 'Expand row'})).toBeVisible();
			await userEvent.click(screen.getByRole('button', {name: 'Expand row'}));
			await vi.advanceTimersByTimeAsync(5000);
			await vi.advanceTimersByTimeAsync(1000);
			await expect.element(screen.getByRole('link').filter({hasText: /version 3/})).toBeVisible();
			await expect.element(screen.getByRole('link').filter({hasText: /version 2/})).not.toBeInTheDocument();
		} finally {
			vi.useRealTimers();
		}
	});

	it('should refresh cached detail data when reopening after a parent refresh', async ({worker}) => {
		vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date']});
		try {
			worker.use(
				http.post(
					endpoints.getProcessDefinitionInstanceStatistics.getUrl(),
					async () =>
						HttpResponse.json(
							createPaginatedResponse({
								items: [
									createProcessDefinitionInstanceStatistics({
										processDefinitionId: 'p1',
										latestProcessDefinitionName: 'Alpha Process',
										hasMultipleVersions: true,
										activeInstancesWithoutIncidentCount: 4,
									}),
								],
								page: {totalItems: 2, startCursor: null, endCursor: null, hasMoreTotalItems: true},
							}),
						),
					{once: true},
				),
				http.post(endpoints.getProcessDefinitionInstanceStatistics.getUrl(), async () => {
					await new Promise<void>((resolve) => {
						setTimeout(() => resolve(), 200);
					});
					return HttpResponse.json(
						createPaginatedResponse({
							items: [
								createProcessDefinitionInstanceStatistics({
									processDefinitionId: 'p2',
									latestProcessDefinitionName: 'Beta Process',
									activeInstancesWithoutIncidentCount: 3,
								}),
							],
							page: {totalItems: 2, startCursor: null, endCursor: null, hasMoreTotalItems: false},
						}),
					);
				}),
				mockQueryProcessDefinitionsEndpoint({successResponse: NO_DRAINING_RESPONSE}),
				http.post(
					endpoints.getProcessDefinitionInstanceVersionStatistics.getUrl(),
					async () => {
						return HttpResponse.json(
							createPaginatedResponse({
								items: [
									createProcessDefinitionInstanceVersionStatistics({
										processDefinitionId: 'p1',
										processDefinitionKey: 'v2',
										processDefinitionVersion: 2,
										activeInstancesWithoutIncidentCount: 3,
									}),
								],
								page: {totalItems: 1, startCursor: null, endCursor: null, hasMoreTotalItems: false},
							}),
						);
					},
					{once: true},
				),
				http.post(endpoints.getProcessDefinitionInstanceVersionStatistics.getUrl(), async () => {
					return HttpResponse.json(
						createPaginatedResponse({
							items: [
								createProcessDefinitionInstanceVersionStatistics({
									processDefinitionId: 'p1',
									processDefinitionKey: 'v3',
									processDefinitionVersion: 3,
									activeInstancesWithoutIncidentCount: 4,
								}),
							],
							page: {totalItems: 1, startCursor: null, endCursor: null, hasMoreTotalItems: false},
						}),
					);
				}),
			);

			const screen = await renderWithRouter(() => <InstancesByProcess />, {path: '/operate-preview'});

			await expect.element(screen.getByRole('button', {name: 'Expand row'})).toBeVisible();
			await userEvent.click(screen.getByRole('button', {name: 'Expand row'}));
			await expect.element(screen.getByRole('link').filter({hasText: /version 2/})).toBeVisible();

			await userEvent.click(screen.getByRole('button', {name: 'Collapse row'}));
			await vi.advanceTimersByTimeAsync(200);
			await expect.element(screen.getByRole('link', {name: /Beta Process/})).toBeVisible();
			await userEvent.click(screen.getByRole('button', {name: 'Expand row'}));

			await expect.element(screen.getByRole('link').filter({hasText: /version 3/})).toBeVisible();
			await expect.element(screen.getByRole('link').filter({hasText: /version 2/})).not.toBeInTheDocument();
		} finally {
			vi.useRealTimers();
		}
	});

	it('should refetch detail data on reopen when an old detail request finishes after a parent refresh while collapsed', async ({
		worker,
	}) => {
		vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval']});
		try {
			worker.use(
				http.post(endpoints.getProcessDefinitionInstanceStatistics.getUrl(), async () =>
					HttpResponse.json(
						createPaginatedResponse({
							items: [
								createProcessDefinitionInstanceStatistics({
									processDefinitionId: 'p1',
									latestProcessDefinitionName: 'Alpha Process',
									hasMultipleVersions: true,
									activeInstancesWithoutIncidentCount: 4,
								}),
							],
							page: {totalItems: 1, startCursor: null, endCursor: null, hasMoreTotalItems: false},
						}),
					),
				),
				mockQueryProcessDefinitionsEndpoint({successResponse: NO_DRAINING_RESPONSE}),
				http.post(
					endpoints.getProcessDefinitionInstanceVersionStatistics.getUrl(),
					async () => {
						await new Promise<void>((resolve) => {
							setTimeout(() => resolve(), 6000);
						});
						return HttpResponse.json(
							createPaginatedResponse({
								items: [
									createProcessDefinitionInstanceVersionStatistics({
										processDefinitionId: 'p1',
										processDefinitionKey: 'v2',
										processDefinitionVersion: 2,
										activeInstancesWithoutIncidentCount: 3,
									}),
								],
								page: {totalItems: 1, startCursor: null, endCursor: null, hasMoreTotalItems: false},
							}),
						);
					},
					{once: true},
				),
				http.post(endpoints.getProcessDefinitionInstanceVersionStatistics.getUrl(), async () => {
					return HttpResponse.json(
						createPaginatedResponse({
							items: [
								createProcessDefinitionInstanceVersionStatistics({
									processDefinitionId: 'p1',
									processDefinitionKey: 'v3',
									processDefinitionVersion: 3,
									activeInstancesWithoutIncidentCount: 4,
								}),
							],
							page: {totalItems: 1, startCursor: null, endCursor: null, hasMoreTotalItems: false},
						}),
					);
				}),
			);

			const screen = await renderWithRouter(() => <InstancesByProcess />, {path: '/operate-preview'});

			await expect.element(screen.getByRole('button', {name: 'Expand row'})).toBeVisible();
			await userEvent.click(screen.getByRole('button', {name: 'Expand row'}));
			await userEvent.click(screen.getByRole('button', {name: 'Collapse row'}));
			await vi.advanceTimersByTimeAsync(5000);
			await vi.advanceTimersByTimeAsync(1000);
			await userEvent.click(screen.getByRole('button', {name: 'Expand row'}));

			await expect.element(screen.getByRole('link').filter({hasText: /version 3/})).toBeVisible();
			await expect.element(screen.getByRole('link').filter({hasText: /version 2/})).not.toBeInTheDocument();
		} finally {
			vi.useRealTimers();
		}
	});

	it('should load fresh details after navigating away and back with a shared query client', async ({worker}) => {
		const queryClient = new QueryClient({
			defaultOptions: {
				queries: {retry: false},
			},
		});

		worker.use(
			http.post(endpoints.getProcessDefinitionInstanceStatistics.getUrl(), async () =>
				HttpResponse.json(
					createPaginatedResponse({
						items: [
							createProcessDefinitionInstanceStatistics({
								processDefinitionId: 'p1',
								latestProcessDefinitionName: 'Alpha Process',
								hasMultipleVersions: true,
								activeInstancesWithoutIncidentCount: 4,
							}),
						],
						page: {totalItems: 1, startCursor: null, endCursor: null, hasMoreTotalItems: false},
					}),
				),
			),
			mockQueryProcessDefinitionsEndpoint({successResponse: NO_DRAINING_RESPONSE}),
			http.post(
				endpoints.getProcessDefinitionInstanceVersionStatistics.getUrl(),
				async () =>
					HttpResponse.json(
						createPaginatedResponse({
							items: [
								createProcessDefinitionInstanceVersionStatistics({
									processDefinitionId: 'p1',
									processDefinitionKey: 'v2',
									processDefinitionVersion: 2,
									activeInstancesWithoutIncidentCount: 3,
								}),
							],
							page: {totalItems: 1, startCursor: null, endCursor: null, hasMoreTotalItems: false},
						}),
					),
				{once: true},
			),
			http.post(endpoints.getProcessDefinitionInstanceVersionStatistics.getUrl(), async () =>
				HttpResponse.json(
					createPaginatedResponse({
						items: [
							createProcessDefinitionInstanceVersionStatistics({
								processDefinitionId: 'p1',
								processDefinitionKey: 'v3',
								processDefinitionVersion: 3,
								activeInstancesWithoutIncidentCount: 4,
							}),
						],
						page: {totalItems: 1, startCursor: null, endCursor: null, hasMoreTotalItems: false},
					}),
				),
			),
		);

		const firstScreen = await renderWithSharedClient(queryClient);
		await expect.element(firstScreen.getByRole('button', {name: 'Expand row'})).toBeVisible();
		await userEvent.click(firstScreen.getByRole('button', {name: 'Expand row'}));
		await expect.element(firstScreen.getByRole('link').filter({hasText: /version 2/})).toBeVisible();
		firstScreen.unmount();

		const secondScreen = await renderWithSharedClient(queryClient);
		await expect.element(secondScreen.getByRole('button', {name: 'Expand row'})).toBeVisible();
		await userEvent.click(secondScreen.getByRole('button', {name: 'Expand row'}));
		await expect.element(secondScreen.getByRole('link').filter({hasText: /version 3/})).toBeVisible();
		await expect.element(secondScreen.getByRole('link').filter({hasText: /version 2/})).not.toBeInTheDocument();
		secondScreen.unmount();
	});

	it('should keep focus on a version link when detail data reorders after refresh', async ({worker}) => {
		vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval']});
		try {
			worker.use(
				http.post(endpoints.getProcessDefinitionInstanceStatistics.getUrl(), async () =>
					HttpResponse.json(
						createPaginatedResponse({
							items: [
								createProcessDefinitionInstanceStatistics({
									processDefinitionId: 'p1',
									latestProcessDefinitionName: 'Alpha Process',
									hasMultipleVersions: true,
									activeInstancesWithoutIncidentCount: 4,
								}),
							],
							page: {totalItems: 1, startCursor: null, endCursor: null, hasMoreTotalItems: false},
						}),
					),
				),
				mockQueryProcessDefinitionsEndpoint({successResponse: NO_DRAINING_RESPONSE}),
				http.post(
					endpoints.getProcessDefinitionInstanceVersionStatistics.getUrl(),
					async () =>
						HttpResponse.json(
							createPaginatedResponse({
								items: [
									createProcessDefinitionInstanceVersionStatistics({
										processDefinitionId: 'p1',
										processDefinitionKey: 'v2',
										processDefinitionVersion: 2,
										activeInstancesWithoutIncidentCount: 5,
									}),
									createProcessDefinitionInstanceVersionStatistics({
										processDefinitionId: 'p1',
										processDefinitionKey: 'v1',
										processDefinitionVersion: 1,
										activeInstancesWithoutIncidentCount: 4,
									}),
								],
								page: {totalItems: 2, startCursor: null, endCursor: null, hasMoreTotalItems: false},
							}),
						),
					{once: true},
				),
				http.post(endpoints.getProcessDefinitionInstanceVersionStatistics.getUrl(), async () =>
					HttpResponse.json(
						createPaginatedResponse({
							items: [
								createProcessDefinitionInstanceVersionStatistics({
									processDefinitionId: 'p1',
									processDefinitionKey: 'v1',
									processDefinitionVersion: 1,
									activeInstancesWithoutIncidentCount: 6,
								}),
								createProcessDefinitionInstanceVersionStatistics({
									processDefinitionId: 'p1',
									processDefinitionKey: 'v2',
									processDefinitionVersion: 2,
									activeInstancesWithoutIncidentCount: 3,
								}),
							],
							page: {totalItems: 2, startCursor: null, endCursor: null, hasMoreTotalItems: false},
						}),
					),
				),
			);

			const screen = await renderWithRouter(() => <InstancesByProcess />, {path: '/operate-preview'});

			await expect.element(screen.getByRole('button', {name: 'Expand row'})).toBeVisible();
			await userEvent.click(screen.getByRole('button', {name: 'Expand row'}));
			await userEvent.tab();
			await userEvent.tab();
			const version2Link = screen.getByRole('link').filter({hasText: /version 2/});
			await expect.element(version2Link).toHaveFocus();
			await vi.advanceTimersByTimeAsync(5000);
			await expect.element(screen.getByRole('link').filter({hasText: /3 instances in version 2/})).toBeVisible();
			await expect.element(screen.getByRole('link').filter({hasText: /version 2/})).toHaveFocus();
		} finally {
			vi.useRealTimers();
		}
	});

	it('should keep focus on a row toggle when parent rows reorder after refresh', async ({worker}) => {
		vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval']});
		try {
			worker.use(
				http.post(
					endpoints.getProcessDefinitionInstanceStatistics.getUrl(),
					async () =>
						HttpResponse.json(
							createPaginatedResponse({
								items: [
									createProcessDefinitionInstanceStatistics({
										processDefinitionId: 'p1',
										latestProcessDefinitionName: 'Alpha Process',
										hasMultipleVersions: true,
										activeInstancesWithoutIncidentCount: 5,
									}),
									createProcessDefinitionInstanceStatistics({
										processDefinitionId: 'p2',
										latestProcessDefinitionName: 'Beta Process',
										hasMultipleVersions: true,
										activeInstancesWithoutIncidentCount: 4,
									}),
								],
								page: {totalItems: 2, startCursor: null, endCursor: null, hasMoreTotalItems: false},
							}),
						),
					{once: true},
				),
				http.post(endpoints.getProcessDefinitionInstanceStatistics.getUrl(), async () =>
					HttpResponse.json(
						createPaginatedResponse({
							items: [
								createProcessDefinitionInstanceStatistics({
									processDefinitionId: 'p2',
									latestProcessDefinitionName: 'Beta Process',
									hasMultipleVersions: true,
									activeInstancesWithoutIncidentCount: 9,
								}),
								createProcessDefinitionInstanceStatistics({
									processDefinitionId: 'p1',
									latestProcessDefinitionName: 'Alpha Process',
									hasMultipleVersions: true,
									activeInstancesWithoutIncidentCount: 5,
								}),
							],
							page: {totalItems: 2, startCursor: null, endCursor: null, hasMoreTotalItems: false},
						}),
					),
				),
				mockQueryProcessDefinitionsEndpoint({successResponse: NO_DRAINING_RESPONSE}),
				http.post(endpoints.getProcessDefinitionInstanceVersionStatistics.getUrl(), async () =>
					HttpResponse.json(
						createPaginatedResponse({
							items: [
								createProcessDefinitionInstanceVersionStatistics({
									processDefinitionId: 'p2',
									processDefinitionKey: 'v1',
									processDefinitionVersion: 1,
									activeInstancesWithoutIncidentCount: 4,
								}),
							],
							page: {totalItems: 1, startCursor: null, endCursor: null, hasMoreTotalItems: false},
						}),
					),
				),
			);

			const screen = await renderWithRouter(() => <InstancesByProcess />, {path: '/operate-preview'});

			await expect.element(screen.getByRole('link', {name: /Beta Process/})).toBeVisible();
			const betaRowToggle = screen.getByRole('row', {name: /Beta Process/}).getByRole('button', {name: 'Expand row'});
			await userEvent.click(betaRowToggle);
			await expect
				.element(screen.getByRole('row', {name: /Beta Process/}).getByRole('button', {name: 'Collapse row'}))
				.toHaveFocus();
			await vi.advanceTimersByTimeAsync(5000);
			await expect.element(screen.getByRole('link', {name: /9 active instances/})).toBeVisible();
			await expect
				.element(screen.getByRole('row', {name: /Beta Process/}).getByRole('button', {name: 'Collapse row'}))
				.toHaveFocus();
		} finally {
			vi.useRealTimers();
		}
	});
});

describe('<InstancesByProcess /> pagination', () => {
	beforeEach(() => {
		sessionStorage.setItem('clientConfig', JSON.stringify(createSystemConfiguration()));
	});

	afterEach(() => {
		sessionStorage.clear();
	});

	beforeEach(() => {
		sessionStorage.setItem('clientConfig', JSON.stringify(createSystemConfiguration()));
	});

	afterEach(() => {
		sessionStorage.clear();
	});

	const buildPage = (processDefinitionId: string, name: string) =>
		HttpResponse.json(
			createPaginatedResponse({
				items: [
					createProcessDefinitionInstanceStatistics({
						processDefinitionId,
						latestProcessDefinitionName: name,
						activeInstancesWithoutIncidentCount: 2,
					}),
				],
				page: {totalItems: 2, startCursor: null, endCursor: null, hasMoreTotalItems: false},
			}),
		);

	it('should load the next page when the bottom of the list is visible', async ({worker}) => {
		// given
		worker.use(
			mockGetProcessDefinitionInstanceStatisticsEndpoint({
				once: true,
				successResponse: buildPage('p1', 'Alpha Process'),
			}),
			mockGetProcessDefinitionInstanceStatisticsEndpoint({
				schema: z.object({page: z.object({from: z.literal(1), limit: z.literal(50)})}),
				successResponse: buildPage('p2', 'Beta Process'),
				failureResponse: FAILURE_RESPONSE,
			}),
			mockQueryProcessDefinitionsEndpoint({successResponse: NO_DRAINING_RESPONSE}),
		);
		const screen = await renderWithRouter(() => <InstancesByProcess />, {path: '/operate-preview'});

		await expect.element(screen.getByRole('link', {name: /Beta Process/})).toBeVisible();
		await expect.element(screen.getByRole('link', {name: /Alpha Process/})).toBeVisible();
	});
});
