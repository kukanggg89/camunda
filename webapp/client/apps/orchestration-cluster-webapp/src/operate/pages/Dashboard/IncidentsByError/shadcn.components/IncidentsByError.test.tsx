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
	mockGetIncidentProcessInstanceStatisticsByErrorEndpoint,
	mockGetIncidentProcessInstanceStatisticsByDefinitionEndpoint,
	mockCurrentUserEndpoint,
} from '#/shared-test-modules/mock-handlers';
import {
	createIncidentProcessInstanceStatisticsByError,
	createIncidentProcessInstanceStatisticsByDefinition,
} from '#/shared-test-modules/api-mocks/incident-statistics';
import {createPaginatedResponse} from '#/shared-test-modules/api-mocks/shared';
import {createCurrentUser} from '#/shared-test-modules/api-mocks/current-user';
import {createSystemConfiguration} from '#/shared-test-modules/api-mocks/system-configuration';
import {IncidentsByError} from './IncidentsByError';

const REQUEST_SCHEMA = z.object({
	page: z.object({
		limit: z.literal(50),
		from: z.number().optional(),
	}),
});
const FAILURE_RESPONSE = new HttpResponse(null, {status: 400});
const ERROR_RESPONSE = new HttpResponse(null, {status: 500});

const PAGE_1_RESPONSE = HttpResponse.json(
	createPaginatedResponse({
		items: [
			createIncidentProcessInstanceStatisticsByError({
				errorHashCode: 1,
				errorMessage: 'Alpha Connection Timeout',
				activeInstancesWithErrorCount: 5,
			}),
			createIncidentProcessInstanceStatisticsByError({
				errorHashCode: 2,
				errorMessage: 'Beta Null Pointer',
				activeInstancesWithErrorCount: 3,
			}),
		],
		page: {totalItems: 2, startCursor: null, endCursor: null, hasMoreTotalItems: false},
	}),
);

const EMPTY_RESPONSE = HttpResponse.json(createPaginatedResponse());

const PAGE_1_OF_2_RESPONSE = HttpResponse.json(
	createPaginatedResponse({
		items: [
			createIncidentProcessInstanceStatisticsByError({
				errorHashCode: 1,
				errorMessage: 'Alpha Connection Timeout',
				activeInstancesWithErrorCount: 5,
			}),
			createIncidentProcessInstanceStatisticsByError({
				errorHashCode: 2,
				errorMessage: 'Beta Null Pointer',
				activeInstancesWithErrorCount: 3,
			}),
		],
		page: {totalItems: 4, startCursor: null, endCursor: null, hasMoreTotalItems: true},
	}),
);

async function renderWithSharedClient(queryClient: QueryClient) {
	const rootRoute = createRootRouteWithContext<{queryClient: QueryClient}>()({
		component: () => <Outlet />,
	});

	const testRoute = createRoute({
		getParentRoute: () => rootRoute,
		path: '/operate-preview',
		component: () => <IncidentsByError />,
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

const PAGE_2_RESPONSE = HttpResponse.json(
	createPaginatedResponse({
		items: [
			createIncidentProcessInstanceStatisticsByError({
				errorHashCode: 3,
				errorMessage: 'Page Two Only Error',
				activeInstancesWithErrorCount: 1,
			}),
		],
		page: {totalItems: 3, startCursor: null, endCursor: null, hasMoreTotalItems: false},
	}),
);

describe('<IncidentsByError />', () => {
	beforeEach(() => {
		sessionStorage.setItem('clientConfig', JSON.stringify(createSystemConfiguration()));
	});

	afterEach(() => {
		sessionStorage.clear();
	});

	it('should render the list of incidents by error', async ({worker}) => {
		worker.use(
			mockGetIncidentProcessInstanceStatisticsByErrorEndpoint({
				schema: REQUEST_SCHEMA,
				successResponse: PAGE_1_RESPONSE,
				failureResponse: FAILURE_RESPONSE,
			}),
		);

		const screen = await renderWithRouter(() => <IncidentsByError />, {path: '/operate-preview'});

		await expect.element(screen.getByText('Alpha Connection Timeout')).toBeVisible();
		await expect.element(screen.getByText('Beta Null Pointer')).toBeVisible();
	});

	it('should fetch the next page when the bottom of the list is visible', async ({worker}) => {
		worker.use(
			mockGetIncidentProcessInstanceStatisticsByErrorEndpoint({
				once: true,
				schema: z.object({page: z.object({from: z.literal(0), limit: z.literal(50)})}),
				successResponse: PAGE_1_OF_2_RESPONSE,
				failureResponse: FAILURE_RESPONSE,
			}),
			mockGetIncidentProcessInstanceStatisticsByErrorEndpoint({
				once: true,
				schema: z.object({page: z.object({from: z.literal(2), limit: z.literal(50)})}),
				successResponse: PAGE_2_RESPONSE,
				failureResponse: FAILURE_RESPONSE,
			}),
		);

		const screen = await renderWithRouter(() => <IncidentsByError />, {path: '/operate-preview'});

		await expect.element(screen.getByText('Page Two Only Error')).toBeVisible();
		await expect.element(screen.getByText('Alpha Connection Timeout')).toBeVisible();
	});

	it('should distinguish similar incident messages by hash in drill-down links', async ({worker}) => {
		worker.use(
			mockGetIncidentProcessInstanceStatisticsByErrorEndpoint({
				successResponse: HttpResponse.json(
					createPaginatedResponse({
						items: [
							createIncidentProcessInstanceStatisticsByError({errorMessage: 'Connection timeout', errorHashCode: -481}),
							createIncidentProcessInstanceStatisticsByError({errorMessage: 'Connection timeout', errorHashCode: 0}),
						],
						page: {totalItems: 2, startCursor: null, endCursor: null, hasMoreTotalItems: false},
					}),
				),
			}),
		);

		const screen = await renderWithRouter(() => <IncidentsByError />, {path: '/operate-preview'});

		await expect
			.element(screen.getByTestId('incident-byError').getByRole('link').nth(0))
			.toHaveAttribute('href', expect.stringContaining('errorMessage=Connection+timeout&incidentErrorHashCode=-481'));
		await expect
			.element(screen.getByTestId('incident-byError').getByRole('link').nth(1))
			.toHaveAttribute('href', expect.stringContaining('errorMessage=Connection+timeout&incidentErrorHashCode=0'));
	});

	it('should preserve incident hash and tenant for expanded process links', async ({worker}) => {
		sessionStorage.setItem(
			'clientConfig',
			JSON.stringify(
				createSystemConfiguration({
					deployment: {
						isMultiTenancyEnabled: true,
						isTenantsApiEnabled: true,
						isWaitStatesEnabled: true,
						maxRequestSize: 0,
					},
				}),
			),
		);
		worker.use(
			mockGetIncidentProcessInstanceStatisticsByErrorEndpoint({
				successResponse: HttpResponse.json(
					createPaginatedResponse({
						items: [
							createIncidentProcessInstanceStatisticsByError({errorMessage: 'Connection timeout', errorHashCode: -481}),
						],
						page: {totalItems: 1, startCursor: null, endCursor: null, hasMoreTotalItems: false},
					}),
				),
			}),
			mockGetIncidentProcessInstanceStatisticsByDefinitionEndpoint({
				successResponse: HttpResponse.json(
					createPaginatedResponse({
						items: [
							createIncidentProcessInstanceStatisticsByDefinition({
								processDefinitionId: 'orders',
								processDefinitionName: 'Orders',
								processDefinitionVersion: 2,
								tenantId: '<tenant-A>',
							}),
							createIncidentProcessInstanceStatisticsByDefinition({
								processDefinitionId: 'orders',
								processDefinitionName: 'Orders',
								processDefinitionVersion: 2,
								tenantId: '<tenant-B>',
							}),
						],
						page: {totalItems: 2, startCursor: null, endCursor: null, hasMoreTotalItems: false},
					}),
				),
			}),
			mockCurrentUserEndpoint({
				successResponse: HttpResponse.json(
					createCurrentUser({
						tenants: [
							{tenantId: '<tenant-A>', name: 'Tenant A', description: null},
							{tenantId: '<tenant-B>', name: 'Tenant B', description: null},
						],
					}),
				),
			}),
		);

		const screen = await renderWithRouter(() => <IncidentsByError />, {path: '/operate-preview'});
		await expect.element(screen.getByRole('button', {name: 'Expand row'})).toBeVisible();
		await userEvent.click(screen.getByRole('button', {name: 'Expand row'}));

		await expect
			.element(screen.getByRole('link', {name: /Tenant A/}))
			.toHaveAttribute(
				'href',
				expect.stringContaining(
					'process=orders&version=2&errorMessage=Connection+timeout&incidentErrorHashCode=-481&tenantId=%3Ctenant-A%3E',
				),
			);
		await expect
			.element(screen.getByRole('link', {name: /Tenant B/}))
			.toHaveAttribute(
				'href',
				expect.stringContaining(
					'process=orders&version=2&errorMessage=Connection+timeout&incidentErrorHashCode=-481&tenantId=%3Ctenant-B%3E',
				),
			);
	});

	it('should not duplicate incident detail requests when a row is expanded after a completed parent refresh', async ({
		worker,
	}) => {
		vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval']});
		try {
			const parentResponse = (errorMessage: string) =>
				HttpResponse.json(
					createPaginatedResponse({
						items: [createIncidentProcessInstanceStatisticsByError({errorHashCode: 1, errorMessage})],
						page: {totalItems: 1, startCursor: null, endCursor: null, hasMoreTotalItems: false},
					}),
				);
			const definitionResponse = (version: number) =>
				HttpResponse.json(
					createPaginatedResponse({
						items: [
							createIncidentProcessInstanceStatisticsByDefinition({
								processDefinitionId: 'orders',
								processDefinitionName: 'Orders',
								processDefinitionVersion: version,
								processDefinitionKey: `orders-v${version}`,
							}),
						],
						page: {totalItems: 1, startCursor: null, endCursor: null, hasMoreTotalItems: false},
					}),
				);
			worker.use(
				http.post(endpoints.getIncidentProcessInstanceStatisticsByError.getUrl(), async () => parentResponse('Alpha'), {
					once: true,
				}),
				http.post(endpoints.getIncidentProcessInstanceStatisticsByError.getUrl(), async () =>
					parentResponse('Alpha refreshed'),
				),
				http.post(
					endpoints.getIncidentProcessInstanceStatisticsByDefinition.getUrl(),
					async () => definitionResponse(2),
					{
						once: true,
					},
				),
				http.post(endpoints.getIncidentProcessInstanceStatisticsByDefinition.getUrl(), async () =>
					definitionResponse(3),
				),
			);

			const screen = await renderWithRouter(() => <IncidentsByError />, {path: '/operate-preview'});

			await expect.element(screen.getByRole('button', {name: 'Expand row'})).toBeVisible();
			await vi.advanceTimersByTimeAsync(5000);
			await expect.element(screen.getByText('Alpha refreshed')).toBeVisible();

			await userEvent.click(screen.getByRole('button', {name: 'Expand row'}));
			await vi.advanceTimersByTimeAsync(1000);
			await expect.element(screen.getByRole('link', {name: /Orders.*version 2/})).toBeVisible();
			await vi.advanceTimersByTimeAsync(1000);
			await expect.element(screen.getByRole('link', {name: /Orders.*version 3/})).not.toBeInTheDocument();
		} finally {
			vi.useRealTimers();
		}
	});

	it('should not duplicate incident detail requests when recovering from an initial detail failure', async ({
		worker,
	}) => {
		vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval']});
		try {
			const definitionResponse = (version: number) =>
				HttpResponse.json(
					createPaginatedResponse({
						items: [
							createIncidentProcessInstanceStatisticsByDefinition({
								processDefinitionId: 'orders',
								processDefinitionName: 'Orders',
								processDefinitionVersion: version,
								processDefinitionKey: `orders-v${version}`,
							}),
						],
						page: {totalItems: 1, startCursor: null, endCursor: null, hasMoreTotalItems: false},
					}),
				);
			worker.use(
				http.post(endpoints.getIncidentProcessInstanceStatisticsByError.getUrl(), async () =>
					HttpResponse.json(
						createPaginatedResponse({
							items: [createIncidentProcessInstanceStatisticsByError({errorHashCode: 1, errorMessage: 'Alpha'})],
							page: {totalItems: 1, startCursor: null, endCursor: null, hasMoreTotalItems: false},
						}),
					),
				),
				http.post(
					endpoints.getIncidentProcessInstanceStatisticsByDefinition.getUrl(),
					async () => new HttpResponse(null, {status: 500}),
					{once: true},
				),
				http.post(
					endpoints.getIncidentProcessInstanceStatisticsByDefinition.getUrl(),
					async () => definitionResponse(2),
					{once: true},
				),
				http.post(endpoints.getIncidentProcessInstanceStatisticsByDefinition.getUrl(), async () =>
					definitionResponse(3),
				),
			);

			const screen = await renderWithSharedClient(new QueryClient({defaultOptions: {queries: {retry: false}}}));

			await expect.element(screen.getByRole('button', {name: 'Expand row'})).toBeVisible();
			await userEvent.click(screen.getByRole('button', {name: 'Expand row'}));
			await vi.advanceTimersByTimeAsync(5000);
			await vi.advanceTimersByTimeAsync(1000);
			await expect.element(screen.getByRole('link', {name: /Orders.*version 2/})).toBeVisible();
			await vi.advanceTimersByTimeAsync(1000);
			await expect.element(screen.getByRole('link', {name: /Orders.*version 3/})).not.toBeInTheDocument();
		} finally {
			vi.useRealTimers();
		}
	});

	it('should request incident details again when a refresh arrives while details are suspended', async ({worker}) => {
		vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval']});
		try {
			worker.use(
				http.post(endpoints.getIncidentProcessInstanceStatisticsByError.getUrl(), async () =>
					HttpResponse.json(
						createPaginatedResponse({
							items: [createIncidentProcessInstanceStatisticsByError({errorHashCode: 1, errorMessage: 'Alpha'})],
							page: {totalItems: 1, startCursor: null, endCursor: null, hasMoreTotalItems: false},
						}),
					),
				),
				http.post(
					endpoints.getIncidentProcessInstanceStatisticsByDefinition.getUrl(),
					async () => {
						await new Promise<void>((resolve) => {
							setTimeout(() => resolve(), 6000);
						});
						return HttpResponse.json(
							createPaginatedResponse({
								items: [
									createIncidentProcessInstanceStatisticsByDefinition({
										processDefinitionId: 'orders',
										processDefinitionName: 'Orders',
										processDefinitionVersion: 2,
										processDefinitionKey: 'orders-v2',
									}),
								],
								page: {totalItems: 1, startCursor: null, endCursor: null, hasMoreTotalItems: false},
							}),
						);
					},
					{once: true},
				),
				http.post(endpoints.getIncidentProcessInstanceStatisticsByDefinition.getUrl(), async () => {
					return HttpResponse.json(
						createPaginatedResponse({
							items: [
								createIncidentProcessInstanceStatisticsByDefinition({
									processDefinitionId: 'orders',
									processDefinitionName: 'Orders',
									processDefinitionVersion: 3,
									processDefinitionKey: 'orders-v2',
								}),
							],
							page: {totalItems: 1, startCursor: null, endCursor: null, hasMoreTotalItems: false},
						}),
					);
				}),
			);

			const screen = await renderWithRouter(() => <IncidentsByError />, {path: '/operate-preview'});

			await expect.element(screen.getByRole('button', {name: 'Expand row'})).toBeVisible();
			await userEvent.click(screen.getByRole('button', {name: 'Expand row'}));
			await vi.advanceTimersByTimeAsync(5000);
			await vi.advanceTimersByTimeAsync(1000);
			await expect.element(screen.getByRole('link', {name: /Orders.*version 3/})).toBeVisible();
			await expect.element(screen.getByRole('link', {name: /Orders.*version 2/})).not.toBeInTheDocument();
		} finally {
			vi.useRealTimers();
		}
	});

	it('should refresh cached incident details when reopening after a parent refresh', async ({worker}) => {
		vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date']});
		try {
			worker.use(
				http.post(
					endpoints.getIncidentProcessInstanceStatisticsByError.getUrl(),
					async () =>
						HttpResponse.json(
							createPaginatedResponse({
								items: [createIncidentProcessInstanceStatisticsByError({errorHashCode: 1, errorMessage: 'Alpha'})],
								page: {totalItems: 2, startCursor: null, endCursor: null, hasMoreTotalItems: true},
							}),
						),
					{once: true},
				),
				http.post(endpoints.getIncidentProcessInstanceStatisticsByError.getUrl(), async () => {
					await new Promise<void>((resolve) => {
						setTimeout(() => resolve(), 200);
					});
					return HttpResponse.json(
						createPaginatedResponse({
							items: [createIncidentProcessInstanceStatisticsByError({errorHashCode: 2, errorMessage: 'Beta'})],
							page: {totalItems: 2, startCursor: null, endCursor: null, hasMoreTotalItems: false},
						}),
					);
				}),
				http.post(
					endpoints.getIncidentProcessInstanceStatisticsByDefinition.getUrl(),
					async () => {
						return HttpResponse.json(
							createPaginatedResponse({
								items: [
									createIncidentProcessInstanceStatisticsByDefinition({
										processDefinitionId: 'orders',
										processDefinitionName: 'Orders',
										processDefinitionVersion: 2,
										processDefinitionKey: 'orders-v2',
									}),
								],
								page: {totalItems: 1, startCursor: null, endCursor: null, hasMoreTotalItems: false},
							}),
						);
					},
					{once: true},
				),
				http.post(endpoints.getIncidentProcessInstanceStatisticsByDefinition.getUrl(), async () => {
					return HttpResponse.json(
						createPaginatedResponse({
							items: [
								createIncidentProcessInstanceStatisticsByDefinition({
									processDefinitionId: 'orders',
									processDefinitionName: 'Orders',
									processDefinitionVersion: 3,
									processDefinitionKey: 'orders-v2',
								}),
							],
							page: {totalItems: 1, startCursor: null, endCursor: null, hasMoreTotalItems: false},
						}),
					);
				}),
			);

			const screen = await renderWithRouter(() => <IncidentsByError />, {path: '/operate-preview'});

			const alphaRowToggle = screen.getByRole('row', {name: /Alpha/}).getByRole('button', {name: 'Expand row'});
			await expect.element(alphaRowToggle).toBeVisible();
			await userEvent.click(alphaRowToggle);
			await expect.element(screen.getByRole('link', {name: /Orders.*version 2/})).toBeVisible();

			await userEvent.click(screen.getByRole('button', {name: 'Collapse row'}));
			await vi.advanceTimersByTimeAsync(200);
			await expect.element(screen.getByRole('link', {name: /Beta/})).toBeVisible();
			await userEvent.click(screen.getByRole('row', {name: /Alpha/}).getByRole('button', {name: 'Expand row'}));

			await expect.element(screen.getByRole('link', {name: /Orders.*version 3/})).toBeVisible();
			await expect.element(screen.getByRole('link', {name: /Orders.*version 2/})).not.toBeInTheDocument();
		} finally {
			vi.useRealTimers();
		}
	});

	it('should refetch incident details on reopen when an old detail request finishes after a parent refresh while collapsed', async ({
		worker,
	}) => {
		vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval']});
		try {
			worker.use(
				http.post(endpoints.getIncidentProcessInstanceStatisticsByError.getUrl(), async () =>
					HttpResponse.json(
						createPaginatedResponse({
							items: [createIncidentProcessInstanceStatisticsByError({errorHashCode: 1, errorMessage: 'Alpha'})],
							page: {totalItems: 1, startCursor: null, endCursor: null, hasMoreTotalItems: false},
						}),
					),
				),
				http.post(
					endpoints.getIncidentProcessInstanceStatisticsByDefinition.getUrl(),
					async () => {
						await new Promise<void>((resolve) => {
							setTimeout(() => resolve(), 6000);
						});
						return HttpResponse.json(
							createPaginatedResponse({
								items: [
									createIncidentProcessInstanceStatisticsByDefinition({
										processDefinitionId: 'orders',
										processDefinitionName: 'Orders',
										processDefinitionVersion: 2,
										processDefinitionKey: 'orders-v2',
									}),
								],
								page: {totalItems: 1, startCursor: null, endCursor: null, hasMoreTotalItems: false},
							}),
						);
					},
					{once: true},
				),
				http.post(endpoints.getIncidentProcessInstanceStatisticsByDefinition.getUrl(), async () => {
					return HttpResponse.json(
						createPaginatedResponse({
							items: [
								createIncidentProcessInstanceStatisticsByDefinition({
									processDefinitionId: 'orders',
									processDefinitionName: 'Orders',
									processDefinitionVersion: 3,
									processDefinitionKey: 'orders-v2',
								}),
							],
							page: {totalItems: 1, startCursor: null, endCursor: null, hasMoreTotalItems: false},
						}),
					);
				}),
			);

			const screen = await renderWithRouter(() => <IncidentsByError />, {path: '/operate-preview'});

			await expect.element(screen.getByRole('button', {name: 'Expand row'})).toBeVisible();
			await userEvent.click(screen.getByRole('button', {name: 'Expand row'}));
			await userEvent.click(screen.getByRole('button', {name: 'Collapse row'}));
			await vi.advanceTimersByTimeAsync(5000);
			await vi.advanceTimersByTimeAsync(1000);
			await userEvent.click(screen.getByRole('button', {name: 'Expand row'}));

			await expect.element(screen.getByRole('link', {name: /Orders.*version 3/})).toBeVisible();
			await expect.element(screen.getByRole('link', {name: /Orders.*version 2/})).not.toBeInTheDocument();
		} finally {
			vi.useRealTimers();
		}
	});

	it('should load fresh incident details after navigating away and back with a shared query client', async ({
		worker,
	}) => {
		const queryClient = new QueryClient({
			defaultOptions: {
				queries: {retry: false},
			},
		});

		worker.use(
			http.post(endpoints.getIncidentProcessInstanceStatisticsByError.getUrl(), async () =>
				HttpResponse.json(
					createPaginatedResponse({
						items: [createIncidentProcessInstanceStatisticsByError({errorHashCode: 1, errorMessage: 'Alpha'})],
						page: {totalItems: 1, startCursor: null, endCursor: null, hasMoreTotalItems: false},
					}),
				),
			),
			http.post(
				endpoints.getIncidentProcessInstanceStatisticsByDefinition.getUrl(),
				async () =>
					HttpResponse.json(
						createPaginatedResponse({
							items: [
								createIncidentProcessInstanceStatisticsByDefinition({
									processDefinitionId: 'orders',
									processDefinitionName: 'Orders',
									processDefinitionVersion: 2,
									processDefinitionKey: 'orders-v2',
								}),
							],
							page: {totalItems: 1, startCursor: null, endCursor: null, hasMoreTotalItems: false},
						}),
					),
				{once: true},
			),
			http.post(endpoints.getIncidentProcessInstanceStatisticsByDefinition.getUrl(), async () =>
				HttpResponse.json(
					createPaginatedResponse({
						items: [
							createIncidentProcessInstanceStatisticsByDefinition({
								processDefinitionId: 'orders',
								processDefinitionName: 'Orders',
								processDefinitionVersion: 3,
								processDefinitionKey: 'orders-v2',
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
		await expect.element(firstScreen.getByRole('link', {name: /Orders.*version 2/})).toBeVisible();
		firstScreen.unmount();

		const secondScreen = await renderWithSharedClient(queryClient);
		await expect.element(secondScreen.getByRole('button', {name: 'Expand row'})).toBeVisible();
		await userEvent.click(secondScreen.getByRole('button', {name: 'Expand row'}));
		await expect.element(secondScreen.getByRole('link', {name: /Orders.*version 3/})).toBeVisible();
		await expect.element(secondScreen.getByRole('link', {name: /Orders.*version 2/})).not.toBeInTheDocument();
		secondScreen.unmount();
	});

	it('should keep focus on an incident link when detail data reorders after refresh', async ({worker}) => {
		vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval']});
		try {
			worker.use(
				http.post(endpoints.getIncidentProcessInstanceStatisticsByError.getUrl(), async () =>
					HttpResponse.json(
						createPaginatedResponse({
							items: [createIncidentProcessInstanceStatisticsByError({errorHashCode: 1, errorMessage: 'Alpha'})],
							page: {totalItems: 1, startCursor: null, endCursor: null, hasMoreTotalItems: false},
						}),
					),
				),
				http.post(
					endpoints.getIncidentProcessInstanceStatisticsByDefinition.getUrl(),
					async () =>
						HttpResponse.json(
							createPaginatedResponse({
								items: [
									createIncidentProcessInstanceStatisticsByDefinition({
										processDefinitionId: 'orders',
										processDefinitionName: 'Orders',
										processDefinitionVersion: 2,
										processDefinitionKey: 'orders-v2',
										activeInstancesWithErrorCount: 6,
									}),
									createIncidentProcessInstanceStatisticsByDefinition({
										processDefinitionId: 'orders',
										processDefinitionName: 'Orders',
										processDefinitionVersion: 1,
										processDefinitionKey: 'orders-v1',
										activeInstancesWithErrorCount: 4,
									}),
								],
								page: {totalItems: 2, startCursor: null, endCursor: null, hasMoreTotalItems: false},
							}),
						),
					{once: true},
				),
				http.post(endpoints.getIncidentProcessInstanceStatisticsByDefinition.getUrl(), async () =>
					HttpResponse.json(
						createPaginatedResponse({
							items: [
								createIncidentProcessInstanceStatisticsByDefinition({
									processDefinitionId: 'orders',
									processDefinitionName: 'Orders',
									processDefinitionVersion: 1,
									processDefinitionKey: 'orders-v1',
									activeInstancesWithErrorCount: 7,
								}),
								createIncidentProcessInstanceStatisticsByDefinition({
									processDefinitionId: 'orders',
									processDefinitionName: 'Orders',
									processDefinitionVersion: 2,
									processDefinitionKey: 'orders-v2',
									activeInstancesWithErrorCount: 2,
								}),
							],
							page: {totalItems: 2, startCursor: null, endCursor: null, hasMoreTotalItems: false},
						}),
					),
				),
			);

			const screen = await renderWithRouter(() => <IncidentsByError />, {path: '/operate-preview'});

			await expect.element(screen.getByRole('button', {name: 'Expand row'})).toBeVisible();
			await userEvent.click(screen.getByRole('button', {name: 'Expand row'}));
			await userEvent.tab();
			await userEvent.tab();
			const version2Link = screen.getByRole('link', {name: /Orders.*version 2/});
			await expect.element(version2Link).toHaveFocus();
			await vi.advanceTimersByTimeAsync(5000);
			await expect.element(screen.getByRole('link', {name: /2 instances with incidents/})).toBeVisible();
			await expect.element(screen.getByRole('link', {name: /Orders.*version 2/})).toHaveFocus();
		} finally {
			vi.useRealTimers();
		}
	});

	it('should keep focus on a row toggle when incident rows reorder after refresh', async ({worker}) => {
		vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval']});
		try {
			worker.use(
				http.post(
					endpoints.getIncidentProcessInstanceStatisticsByError.getUrl(),
					async () =>
						HttpResponse.json(
							createPaginatedResponse({
								items: [
									createIncidentProcessInstanceStatisticsByError({
										errorHashCode: 1,
										errorMessage: 'Alpha',
										activeInstancesWithErrorCount: 4,
									}),
									createIncidentProcessInstanceStatisticsByError({
										errorHashCode: 2,
										errorMessage: 'Beta',
										activeInstancesWithErrorCount: 3,
									}),
								],
								page: {totalItems: 2, startCursor: null, endCursor: null, hasMoreTotalItems: false},
							}),
						),
					{once: true},
				),
				http.post(endpoints.getIncidentProcessInstanceStatisticsByError.getUrl(), async () =>
					HttpResponse.json(
						createPaginatedResponse({
							items: [
								createIncidentProcessInstanceStatisticsByError({
									errorHashCode: 2,
									errorMessage: 'Beta',
									activeInstancesWithErrorCount: 8,
								}),
								createIncidentProcessInstanceStatisticsByError({
									errorHashCode: 1,
									errorMessage: 'Alpha',
									activeInstancesWithErrorCount: 4,
								}),
							],
							page: {totalItems: 2, startCursor: null, endCursor: null, hasMoreTotalItems: false},
						}),
					),
				),
				http.post(endpoints.getIncidentProcessInstanceStatisticsByDefinition.getUrl(), async () =>
					HttpResponse.json(
						createPaginatedResponse({
							items: [
								createIncidentProcessInstanceStatisticsByDefinition({
									processDefinitionId: 'orders',
									processDefinitionName: 'Orders',
									processDefinitionVersion: 1,
									processDefinitionKey: 'orders-v1',
								}),
							],
							page: {totalItems: 1, startCursor: null, endCursor: null, hasMoreTotalItems: false},
						}),
					),
				),
			);

			const screen = await renderWithRouter(() => <IncidentsByError />, {path: '/operate-preview'});

			await expect.element(screen.getByRole('row', {name: /Beta/})).toBeVisible();
			const betaRowToggle = screen.getByRole('row', {name: /Beta/}).getByRole('button', {name: 'Expand row'});
			await userEvent.click(betaRowToggle);
			await expect
				.element(screen.getByRole('row', {name: /Beta/}).getByRole('button', {name: 'Collapse row'}))
				.toHaveFocus();
			await vi.advanceTimersByTimeAsync(5000);
			await expect.element(screen.getByRole('link', {name: /8 instances with incidents.*Beta/})).toBeVisible();
			await expect
				.element(screen.getByRole('row', {name: /Beta/}).getByRole('button', {name: 'Collapse row'}))
				.toHaveFocus();
		} finally {
			vi.useRealTimers();
		}
	});

	it('should show an error state when the request fails', async ({worker}) => {
		worker.use(
			mockGetIncidentProcessInstanceStatisticsByErrorEndpoint({
				successResponse: ERROR_RESPONSE,
			}),
		);

		const screen = await renderWithRouter(() => <IncidentsByError />, {path: '/operate-preview'});

		await expect.element(screen.getByRole('table', {name: 'Process incidents by error message'})).toBeVisible();
		await expect.element(screen.getByText("Couldn't fetch data")).toBeVisible();
	});

	it('should show the healthy-processes empty state when there are no incidents', async ({worker}) => {
		worker.use(
			mockGetIncidentProcessInstanceStatisticsByErrorEndpoint({
				schema: REQUEST_SCHEMA,
				successResponse: EMPTY_RESPONSE,
				failureResponse: FAILURE_RESPONSE,
			}),
		);

		const screen = await renderWithRouter(() => <IncidentsByError />, {path: '/operate-preview'});

		await expect.element(screen.getByRole('heading', {name: 'Process incidents by error message'})).toBeVisible();
		await expect.element(screen.getByText('Your processes are healthy')).toBeVisible();
	});
});
